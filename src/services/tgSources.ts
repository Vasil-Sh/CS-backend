/**
 * «Telegram-джерела»: public t.me channels we read without an account (t.me/s/<handle> — the web preview, ~20 newest posts),
 * every post parsed into a tip against our own match feed, tips settled by the series score from matches_history.
 * Channels: the public links users added to «Telegram-групи» + the ones an admin adds for a test. Invites (t.me/+…) are skipped.
 */
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { pool } from '../db/client';
import { cleanHandle, validHandle } from './telegramAvatar';
import { tipMarketKey } from './predictorMarkets';
import { psSettleOpen } from './pandascoreFeed';
import { ownMark, parseTgPage, parseTgPost, resultMark, type TgCandidate, type TgParsed, type TgRules } from './tgPostParser';
import { teamKey } from './matchFeed';
import { isNight } from './nightMode';
import { closeOcr, ocrImage, slipFromOcr } from './tgOcr';
import { feedMatches, placedLive, sameName, verifyTips, type FeedMatch, type Leg } from './tgVerify';
import { recordServerError } from './serverErrors';
import { abbreviations } from '../utils/teamAbbrev';
import { aiLine, aiPickOpponent, aiReadBatch, cleanTip, aiReadPost, currencyCode, loadImages, readerReady, type AiRead, type AiTip, type Img } from './tgAi';
import { bookmakerOf, bookName, comboOf, slipBet, slipIdOf } from './tgSlip';
import { getDota2LogoDir, getLocalLogoDir, lookupDota2LocalLogo, lookupLocalLogo } from './logoStore';
import { normalizeLogoName, readCustomLogo } from './teamLogos';
import { channelExamples, countTemplate, marketToAi, fullTip, loadReaderAccuracy, runRulesGolden, sameTip, surelyNotTip, templateTrusted, type Template } from './tgLearn';
import { normalizeTeam } from '../utils/matchUtils';
import { accountEnabled, fetchPrivatePage, inviteHash, inviteInfo, privateHandle, privateId } from './tgAccount';

export const TG_EVERY_MS = 10 * 60_000, TG_NIGHT_MS = 60 * 60_000;
const GAP_MS = 1500;

/** «t.me/kiberprognoz_ua», «@kiberprognoz_ua» → handle; invites and junk → null. */
export function publicHandle(link: string | null | undefined): string | null {
  const raw = String(link || '').trim();
  if (!raw || /t\.me\/(\+|joinchat)/i.test(raw) || raw.startsWith('+')) return null;
  const h = cleanHandle(raw.replace(/^(https?:\/\/)?(www\.)?(t|telegram)\.me\/(s\/)?/i, '')).toLowerCase();
  return validHandle(h) ? h : null;
}

/** t.me's mood: when it limits us (429 / a captcha), the pause until, how many times since the start. */
export const tme = { limitedUntil: 0, fails: 0, limitedCount: 0, lastStatus: 0, lastAt: null as string | null };

/** The channel's page: its last ~20 posts, or the ~20 before post `before` (the archive). */
export async function fetchChannelPage(handle: string, before?: number) {
  const pid = privateId(handle);
  if (pid) return fetchPrivatePage(pid, before); // a private channel: through our Telegram account
  if (tme.limitedUntil > Date.now()) throw new Error(`t.me обмежив запити — пауза до ${new Date(tme.limitedUntil).toISOString().slice(11, 16)} UTC`);
  const res = await fetch(`https://t.me/s/${handle}${before ? `?before=${before}` : ''}`, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; MatchIQ/1.0)', 'accept-language': 'en' }, signal: AbortSignal.timeout(10_000), redirect: 'follow' });
  tme.lastStatus = res.status; tme.lastAt = new Date().toISOString();
  const body = res.ok ? await res.text() : '';
  // too many requests / a captcha page instead of the channel: a pause that doubles each time (5 min → 1 h), the next pass waits it out
  if (res.status === 429 || res.status === 403 || (/captcha|too many requests|flood/i.test(body.slice(0, 3000)) && !/tgme_widget_message/.test(body))) {
    tme.fails++; tme.limitedUntil = Date.now() + Math.min(60, 5 * 2 ** (tme.fails - 1)) * 60_000; tme.limitedCount++;
    throw new Error(`t.me обмежив запити (${res.status})`);
  }
  if (!res.ok) throw new Error(`t.me відповів ${res.status}`);
  tme.fails = 0;
  return parseTgPage(body);
}

/** Matches a post can be about: the feed caches (today and on) + finished ones of the last 3 days, with team aliases. */
/** Matches a post can be about: the feeds + the history (last 3 days, or from `since` when re-reading older posts). */
export async function tgCandidates(since?: string): Promise<TgCandidate[]> {
  const al = await pool.query<{ game: string; canonical: string; alias: string }>('SELECT game, canonical, alias FROM team_aliases').catch(() => ({ rows: [] as { game: string; canonical: string; alias: string }[] }));
  const byKey = new Map<string, string[]>();
  for (const r of al.rows) { const k = `${r.game}:${teamKey(r.canonical)}`; (byKey.get(k) || byKey.set(k, []).get(k)!).push(r.alias); }
  const aliases = (g: string, n: string) => [...(byKey.get(`${g}:${teamKey(n)}`) || []), ...abbreviations(n)]; // + «NAVI» for «Natus Vincere»
  const out = new Map<string, TgCandidate>();
  for (const game of ['cs2', 'dota2'] as const) {
    const f = join(process.cwd(), '.cache', `${game}_matches.json`);
    try {
      if (!existsSync(f)) continue;
      const data = JSON.parse(readFileSync(f, 'utf8')).data as { id: string; nameTeam1: string; nameTeam2: string; startDate?: string | null; date: string; status?: string }[];
      for (const m of data || []) {
        if (!m?.id || !m.nameTeam1 || !m.nameTeam2) continue;
        out.set(m.id, { id: String(m.id), game, team1: String(m.nameTeam1), team2: String(m.nameTeam2), start: m.startDate || `${m.date}T12:00:00Z`, aliases1: aliases(game, String(m.nameTeam1)), aliases2: aliases(game, String(m.nameTeam2)), ...(m.status === 'finished' ? { done: true } : {}) });
      }
    } catch { /* a broken cache is skipped */ }
  }
  for (const fm of feedMatches()) { const c = out.get(fm.id); if (c && fm.status === 'finished') c.done = true; }
  const hist = await pool.query<{ id: string; game: string; team1: string; team2: string; date: string }>(
    `SELECT match_id AS id, game, team1, team2, to_char(date, 'YYYY-MM-DD') AS date FROM matches_history WHERE date >= LEAST(CURRENT_DATE - 3, COALESCE($1::date - 1, CURRENT_DATE - 3))`, [since ? since.slice(0, 10) : null]).catch(() => ({ rows: [] as { id: string; game: string; team1: string; team2: string; date: string }[] }));
  for (const m of hist.rows) {
    if (out.has(m.id)) continue;
    const game = m.game === 'dota2' ? 'dota2' : 'cs2';
    out.set(m.id, { id: m.id, game, team1: m.team1, team2: m.team2, start: `${m.date}T12:00:00Z`, aliases1: aliases(game, m.team1), aliases2: aliases(game, m.team2), done: true });
  }
  // matches our feed does not have, but another channel already named in full (a tier-3 cup): a slip that writes one team
  // and shows the other by its logo finds its opponent there — at the time of the earliest post about it
  const known = new Set([...out.values()].map((m) => `${m.game}|${[teamKey(m.team1), teamKey(m.team2)].sort().join('|')}`));
  const tg = await pool.query<{ id: string; game: string; team1: string; team2: string; at: string }>(
    `SELECT match_id AS id, game, team1, team2, min(posted_at)::text AS at FROM tg_posts
      WHERE kind = 'bet' AND match_id LIKE 'tg:%' AND match_id NOT LIKE 'tg:express%' AND team1 IS NOT NULL AND team2 IS NOT NULL AND team1 <> '' AND team2 <> ''
        AND posted_at > LEAST(now() - interval '2 days', COALESCE($1::timestamptz - interval '1 day', now() - interval '2 days'))
      GROUP BY match_id, game, team1, team2`, [since ?? null]).catch(() => ({ rows: [] as { id: string; game: string; team1: string; team2: string; at: string }[] }));
  for (const m of tg.rows) {
    const game = m.game === 'dota2' ? 'dota2' : 'cs2', k = `${game}|${[teamKey(m.team1), teamKey(m.team2)].sort().join('|')}`;
    if (known.has(k) || out.has(m.id)) continue;
    known.add(k);
    out.set(m.id, { id: m.id, game, team1: m.team1, team2: m.team2, start: new Date(m.at).toISOString(), aliases1: aliases(game, m.team1), aliases2: aliases(game, m.team2) });
  }
  return [...out.values()];
}

const gameOk = (chGame: string, p: TgParsed) => chGame === 'both' || !('match' in p) || !p.match || p.match.game === chGame;

type PagePost = { id: number; at: string; text: string; photos: string[]; poll?: boolean; replyTo?: number };

/** The caption + what OCR read on its screenshots (up to 2) — what the parser sees. */
/** What a bet slip on the screenshot shows: its state and money. */
export interface Slip { status: NonNullable<AiTip['status']>; stake: number | null; currency: string | null; payout: number | null; /** payout ÷ stake as the slip shows it — the true odds of the bet */ odds?: number | null }
const STATUS_UA: Record<string, string> = { won: 'виграш', lost: 'програш', pending: 'очікується', cashout: 'продано', void: 'повернення' };

type Read = { ocr: string; full: string; ai?: boolean; slip?: Slip | null; tip?: AiRead; readBy: 'ai' | 'rules' | 'template' | 'cache' | 'ocr' | 'slip' | 'caption'; hash?: string | null; parsed?: TgParsed; ocrBy?: Map<string, string>; ocrRaw?: string };
/** What one post says, the cheapest way that is still right:
 *  surely not a tip by plain rules → no request; a channel whose text template the parser knows → no request;
 *  the same screenshot read before → its answer; else the reader (with the channel's corrected examples) — or OCR when no reader answers. */
async function readPost(ctx: Ctx, post: PagePost): Promise<Read> {
  const hint = profileHint(ctx.ch.profile);
  if (!post.photos.length) {
    const cap = parseTgPost(post.text, post.at, ctx.list, ctx.ch.rules || {});
    if (surelyNotTip(post.text, cap)) { saved.rules++; return { ocr: 'Правила: не прогноз (без кф і слів про ставку)', full: '', ai: true, readBy: 'rules' }; }
    if (templateTrusted(ctx.ch.template) && fullTip(cap)) { saved.template++; return { ocr: 'Шаблон каналу: прочитано без ШІ', full: post.text, readBy: 'template' }; }
  }
  let hash: string | null = null, ai: AiRead | null = ctx.pre.get(post.id) ?? null, readBy: Read['readBy'] = 'ai';
  let ocrText: string | null = null;
  const ocrBy = new Map<string, string>();
  const ocrAll = async () => { if (ocrText == null) { const parts: string[] = []; for (const url of post.photos.slice(0, 2)) { const t = await ocrImage(url); ocrBy.set(url, t); if (t) parts.push(t); } ocrText = parts.join('\n\n'); } return ocrText; };
  const ocrSlip = (t: string): Slip | null => { const s0 = slipFromOcr(t); return s0 ? { status: s0.status, stake: s0.stake, currency: s0.currency, payout: s0.payout, odds: s0.odds } : null; };
  if (!ai) {
    const { imgs, hash: h } = post.photos.length ? await loadImages(post.photos) : { imgs: [], hash: null };
    hash = h;
    if (hash) {
      // the same slip posted again (here or in another channel): its answer, not a new request — unless the admin found it wrong
      // only with the same caption: channels reuse one picture (a team's banner) for different tips written in the caption,
      // and a reading the admin found wrong or fixed is never reused
      const hit = (await pool.query<{ ai_raw: AiTip; text: string | null }>(`SELECT ai_raw, text FROM tg_posts WHERE img_hash = $1 AND ai_raw IS NOT NULL AND NOT ai_wrong AND read_wrong IS NOT TRUE AND fixed_by IS NULL
          AND read_by IN ('ai', 'slip') ORDER BY posted_at DESC LIMIT 5`, [hash])).rows.find((r) => sameCaption(r.text, post.text));
      if (hit) { ai = { ...cleanTip(hit.ai_raw), by: 'вже читали цей скрін' }; readBy = 'cache'; saved.cache++; }
    }
    if (!ai && post.photos.length) {
      // the tip written in the caption, the screenshot only for the money: the caption parsed, the money by OCR — no request
      const cap = parseTgPost(post.text, post.at, ctx.list, ctx.ch.rules || {});
      if (fullTip(cap)) {
        const t = await ocrAll(), slip = ocrSlip(t);
        saved.caption++;
        return { ocr: `Прогноз з підпису, гроші з OCR${slip?.stake ? `: ставка ${slip.stake}${slip.currency ? ` ${slip.currency}` : ''}` : ''}\n${t}`, full: post.text, slip, readBy: 'caption', hash, ocrBy };
      }
      // a bookmaker's slip OCR reads in full (teams, market, pick, odds): no request
      const t = await ocrAll(), sb = slipBet(t, post.at, ctx.list);
      if (sb) {
        const slip = ocrSlip(t);
        saved.slip++;
        const tip: AiRead = { ...marketToAi(sb.market, sb.pick || null, sb.odds), team1: sb.match.team1, team2: sb.match.team2, status: slip?.status ?? null, stake: slip?.stake ?? null, currency: slip?.currency ?? null, payout: slip?.payout ?? null };
        return { ocr: `Квиток прочитано OCR без ШІ: ${sb.market}${sb.pick ? ` · ${sb.pick}` : ''} @${sb.odds}${slip?.stake ? ` · ставка ${slip.stake}${slip.currency ? ` ${slip.currency}` : ''}` : ''}\n${t}`, full: '', slip, tip, readBy: 'slip', hash, parsed: sb, ocrBy };
      }
    }
    if (!ai) ai = await aiReadPost(post.text, post.photos, hint, { imgs, examples: ctx.examples });
  }
  if (ai) {
    const line = aiLine(ai);
    const st0 = ai.status || 'pending', so = ai.stake && ai.payout && ai.payout > ai.stake && st0 !== 'cashout' && st0 !== 'void' ? Math.round((ai.payout / ai.stake) * 100) / 100 : null;
    let slip: Slip | null = ai.status || (ai.isTip && ai.stake) ? { status: st0, stake: ai.stake && ai.stake > 0 ? ai.stake : null, currency: currencyCode(ai.currency), payout: ai.payout && ai.payout > 0 ? ai.payout : null, odds: so && so <= 50 ? so : null } : null;
    // a tip with a screenshot: OCR reads it too — the money the reader missed (a weaker reader), and a second opinion (the «Сумнівно» check)
    let ocrRaw = '';
    if (ai.isTip && post.photos.length) {
      ocrRaw = await ocrAll();
      const o = ocrSlip(ocrRaw);
      if (!(slip?.stake && slip.currency) && o?.stake && o.currency) slip = { ...o, status: slip?.status && slip.status !== 'pending' ? slip.status : o.status };
    }
    const money = slip ? ` · квиток: ${STATUS_UA[slip.status]}${slip.stake ? `, ставка ${slip.stake}${slip.currency ? ` ${slip.currency}` : ''}` : ''}${slip.payout ? `, виплата ${slip.payout}` : ''}` : '';
    const legsTxt = ai.market === 'express' && ai.legs?.length ? ` · ${ai.legs.map((l) => `${l.team1} — ${l.team2}: ${l.pick || ''}${l.odds ? ` @${l.odds}` : ''}`).join('; ')}` : '';
    const who = ai.by ? ` (${ai.by})` : '', doubt = ai.doubt ? ` · РОЗБІЖНІСТЬ: ${ai.doubt}` : '';
    return { ocr: `ШІ${who}: ${line ? line.replace(/\n/g, ' · ') : 'не прогноз'}${legsTxt}${money}${doubt}`, full: line, ai: true, slip, tip: ai, readBy, hash, ocrBy, ocrRaw };
  }
  // no reader answered: what OCR read, with the slip's money (the AI reads it again when a reader is back — readerReady in the cycle)
  const ocr = await ocrAll();
  const slip = ocrSlip(ocr);
  // no reader: a bookmaker's slip OCR reads in full is still a tip (the AI reads it again later)
  const sb = post.photos.length ? slipBet(ocr, post.at, ctx.list) : null;
  if (sb) return { ocr: `Квиток прочитано OCR без ШІ: ${sb.market}${sb.pick ? ` · ${sb.pick}` : ''} @${sb.odds}\n${ocr}`, full: '', slip, readBy: 'slip', hash, parsed: sb, ocrBy };
  return { ocr, full: [post.text, ocr].filter(Boolean).join('\n'), readBy: 'ocr', hash, slip, ocrBy };
}
/** The same caption, give or take spaces, case, emoji and punctuation (a reposted slip keeps its words). */
export const sameCaption = (a: string | null | undefined, b: string | null | undefined) => {
  const n = (x: string | null | undefined) => (x || '').toLowerCase().replace(/[^\p{L}\p{N}.,+-]+/gu, ' ').trim();
  return n(a) === n(b);
};
/** Requests not spent since the start: posts sorted by rules, by a channel's template, slips read before (shown in the admin). */
export const saved = { rules: 0, template: 0, cache: 0, slip: 0, caption: 0, since: new Date().toISOString() };

/** Channels a post points to (t.me/<name>, @name): candidates to add, counted. Bots, the channel itself and channels already added are skipped. */
export function linkedHandles(text: string, own: string): string[] {
  const out = new Set<string>();
  for (const m of (text || '').matchAll(/(?:t(?:elegram)?\.me\/(?:s\/)?|(?<![\w.])@)([a-z][\w]{4,31})(?![\w/]*\?start)/gi)) {
    const h = m[1].toLowerCase();
    if (h === own || /bot$/.test(h) || ['joinchat', 'share', 'addstickers', 'proxy', 'iv', 'c'].includes(h)) continue;
    out.add(h);
  }
  return [...out];
}
async function noteCandidates(own: string, text: string): Promise<void> {
  const hs = linkedHandles(text, own);
  if (!hs.length) return;
  await pool.query(`INSERT INTO tg_candidates(handle, seen_in, mentions, last_at)
      SELECT h, ARRAY[$2::text], 1, now() FROM unnest($1::text[]) AS h WHERE NOT EXISTS (SELECT 1 FROM tg_channels c WHERE c.handle = h)
      ON CONFLICT (handle) DO UPDATE SET mentions = tg_candidates.mentions + 1, last_at = now(),
        seen_in = CASE WHEN $2 = ANY(tg_candidates.seen_in) THEN tg_candidates.seen_in ELSE (tg_candidates.seen_in || $2::text)[1:10] END`, [hs, own]);
}

/** Why a saved tip is doubtful, or null: the caption, the slip read by OCR or the money say something else than what was saved. */
export function doubtOf(saved: Extract<TgParsed, { kind: 'bet' }>, cap: TgParsed, slipB: Extract<TgParsed, { kind: 'bet' }> | null, ai: AiTip | null, ocrMoney: { stake: number; currency: string | null } | null): string | null {
  const show = (b: Extract<TgParsed, { kind: 'bet' }>) => `${b.market}${b.pick ? ` · ${b.pick}` : ''}`;
  const same = (a: Extract<TgParsed, { kind: 'bet' }>, b: Extract<TgParsed, { kind: 'bet' }>) => a.market === b.market && (!a.pick || !b.pick || sameName(a.pick, b.pick));
  const out: string[] = [];
  // the caption names a full tip on this match, another bet
  if (cap.kind === 'bet' && cap.match.id === saved.match.id && (cap.pick || /Total/.test(cap.market)) && !same(cap, saved)) out.push(`у підписі ${show(cap)}`);
  // the slip OCR reads in full shows another bet on this match
  if (slipB && slipB.match.id === saved.match.id && !same(slipB, saved)) out.push(`на квитку ${show(slipB)}`);
  // the reader's stake and OCR's differ (more than 2 %)
  if (ai?.stake && ocrMoney?.stake && Math.abs(ai.stake - ocrMoney.stake) > Math.max(1, ocrMoney.stake * 0.02)) out.push(`сума: ШІ ${ai.stake}, OCR ${ocrMoney.stake}`);
  return out.length ? `Записано ${show(saved)}, а ${out.join('; ')}` : null;
}

/** A team's logo as an image for the reader (an uploaded one, else the local HLTV / Dota 2 store), or null. */
async function logoImg(game: 'cs2' | 'dota2', name: string): Promise<Img | null> {
  try {
    const custom = await readCustomLogo(game, normalizeLogoName(name));
    if (custom && /png|jpe?g|webp/i.test(custom.mime)) return { mime: custom.mime, b64: custom.data.toString('base64') };
    const file = game === 'dota2' ? lookupDota2LocalLogo(name) : lookupLocalLogo(name);
    if (!file || !/\.(png|jpe?g|webp)$/i.test(file)) return null;
    const path = join(game === 'dota2' ? getDota2LogoDir() : getLocalLogoDir(), file);
    if (!existsSync(path)) return null;
    return { mime: /\.png$/i.test(file) ? 'image/png' : /\.webp$/i.test(file) ? 'image/webp' : 'image/jpeg', b64: readFileSync(path).toString('base64') };
  } catch { return null; }
}

/** The tip as a parsed bet once its match is known: the reader's answer read against that match. */
function onMatch(ctx: Ctx, post: PagePost, tip: AiTip, m: TgCandidate): TgParsed | null {
  const list = ctx.list.some((c) => c.id === m.id) ? ctx.list : [...ctx.list, m];
  const p = parseTgPost(aiLine({ ...tip, isTip: true, team1: m.team1, team2: m.team2 }), post.at, list.filter((c) => c.id === m.id), ctx.ch.rules || {});
  return p.kind === 'bet' && p.match.id === m.id ? roundsMarket(p, tip) : null;
}

/** The slip names one team, the other is only its logo: our matches of that team around the post, the reader picks the logo on the slip. */
async function opponentByLogo(ctx: Ctx, post: PagePost, parsed: TgParsed, tip: AiTip | null): Promise<TgParsed | null> {
  if (!tip?.isTip || !post.photos.length) return null;
  const at = Date.parse(post.at);
  const named = [tip.pick, tip.team1, tip.team2].filter((x): x is string => !!x && x.length >= 2);
  const mine = (c: TgCandidate) => named.find((n) => sameName(n, c.team1) || sameName(n, c.team2));
  const near = ctx.list.filter((c) => {
    const st = Date.parse(c.start);
    return !!mine(c) && Number.isFinite(st) && st >= at - 5 * 3_600_000 && st <= at + 18 * 3_600_000 && !(c.done && st < at - 2.5 * 3_600_000);
  });
  if (near.length < 2 || near.length > 6) return null;
  const team = mine(near[0])!;
  const opts: { name: string; logo: Img; c: TgCandidate }[] = [];
  for (const c of near) {
    const opp = sameName(team, c.team1) ? c.team2 : c.team1;
    const logo = await logoImg(c.game, opp);
    if (logo) opts.push({ name: opp, logo, c });
  }
  if (opts.length < 2) return null;
  const { imgs } = await loadImages(post.photos);
  const k = await aiPickOpponent(team, imgs.slice(0, 2), opts).catch(() => null);
  return k ? onMatch(ctx, post, tip, opts[k - 1].c) : null;
}

/** «Подстрахую ещё», «Последняя на сегодня»: a tip with no match of its own is about the channel's previous tip (≤ 3 h before),
 *  when the team it names (if any) plays in that match and that match was not over by then. */
async function fromPrevTip(ctx: Ctx, post: PagePost, parsed: TgParsed, tip: AiTip | null): Promise<TgParsed | null> {
  if (!tip?.isTip || tip.market === 'express') return null;
  const prev = (await pool.query<{ match_id: string; game: string | null; team1: string; team2: string }>(
    `SELECT match_id, game, team1, team2 FROM tg_posts WHERE handle = $1 AND post_id < $2 AND kind = 'bet' AND match_id IS NOT NULL AND match_id NOT LIKE 'tg:express%'
       AND team1 IS NOT NULL AND team2 IS NOT NULL AND posted_at > $3::timestamptz - interval '3 hours' ORDER BY post_id DESC LIMIT 1`, [ctx.handle, post.id, post.at])).rows[0];
  if (!prev) return null;
  const named = [tip.pick, tip.team1, tip.team2].filter((x): x is string => !!x && x.length >= 2);
  if (named.length && !named.some((n) => sameName(n, prev.team1) || sameName(n, prev.team2))) return null;
  const c = ctx.list.find((x) => x.id === prev.match_id) ?? { id: prev.match_id, game: prev.game === 'dota2' ? 'dota2' as const : 'cs2' as const, team1: prev.team1, team2: prev.team2, start: post.at };
  const f = ctx.feed.find((x) => x.id === prev.match_id);
  if (f?.status === 'finished' && Date.parse(post.at) > Date.parse(f.start) + 4 * 3_600_000) return null;
  return onMatch(ctx, post, tip, c);
}

/** Map totals / handicaps in rounds: the match from the parser, the market from the reader's answer. */
function roundsMarket(parsed: TgParsed, tip: AiTip): TgParsed {
  if (!((tip.market === 'map_total' || tip.market === 'map_handicap') && parsed.kind === 'bet' && tip.line != null)) return parsed;
  const n = tip.map || 1;
  return tip.market === 'map_total'
    ? { ...parsed, market: `Map ${n} Total ${tip.over === false ? 'Under' : 'Over'} ${Math.abs(tip.line)}`, pick: '' }
    : { ...parsed, market: `Map ${n} Handicap ${tip.line > 0 ? '+' : '-'}${Math.abs(tip.line)}` };
}

/** The second, third … bet of one post: an album of slips (each OCR reads in full) or several bet lines in the caption («1 карта NAVI 1.8, 2 карта Spirit 2.1»).
 *  Each is a row of its own (post id × 1000 + n, part_of = the post), counted and settled like any tip; rebuilt when the post is read again. */
async function saveExtras(ctx: Ctx, post: PagePost, main: Extract<TgParsed, { kind: 'bet' }>, ocrBy?: Map<string, string>, tip?: AiTip | null): Promise<void> {
  const { handle, list, ch } = ctx;
  await pool.query('DELETE FROM tg_posts WHERE handle = $1 AND part_of = $2 AND fixed_by IS NULL', [handle, post.id]);
  const key = (b: Extract<TgParsed, { kind: 'bet' }>) => `${b.match.id}|${b.market}|${normalizeTeam(b.pick || '')}`;
  const seen = new Set([key(main)]);
  const found: { bet: Extract<TgParsed, { kind: 'bet' }>; text: string; slip: Slip | null }[] = [];
  // an album: each screenshot a slip of its own
  if (post.photos.length >= 2) {
    for (const url of post.photos.slice(0, 4)) {
      const t = ocrBy?.get(url) ?? await ocrImage(url);
      const b = t ? slipBet(t, post.at, list) : null;
      if (!b || seen.has(key(b))) continue;
      seen.add(key(b));
      const o = slipFromOcr(t);
      found.push({ bet: b, text: `Квиток з альбому: ${b.match.team1} — ${b.match.team2}`, slip: o ? { status: o.status, stake: o.stake, currency: o.currency, payout: o.payout, odds: o.odds } : null });
    }
  }
  // one screenshot, several bets (two bet cards, a bet history's rows): the reader's «more», each with its own slip money
  for (const m of tip?.isTip ? (tip.more || []).slice(0, 5) : []) {
    const t: AiTip = { ...m, isTip: true, game: tip!.game };
    const line = aiLine(t);
    if (!line) continue;
    const b0 = parseTgPost(line, post.at, list, ch.rules || {});
    const b = roundsMarket(b0, t);
    if (b.kind !== 'bet' || seen.has(key(b))) continue;
    seen.add(key(b));
    found.push({ bet: b, text: `Ставка зі скріну: ${line.replace(/\n/g, ' · ')}`, slip: m.status ? { status: m.status, stake: m.stake ?? null, currency: m.currency ?? null, payout: m.payout ?? null, odds: m.odds ?? null } : null });
  }
  // the caption: several bet lines, each read with the lines that are not bets (the match)
  const lines = post.text.split('\n').map((l) => l.trim()).filter(Boolean);
  const betLine = (l: string) => /(?:^|[^\d])[1-9]\d?[.,]\d{1,3}(?!\d)|(?<![\p{L}])(карт[аеуы]|map|фора|тотал|п[12])(?![\p{L}])/iu.test(l);
  const bets = lines.filter(betLine), rest = lines.filter((l) => !betLine(l));
  if (bets.length >= 2 && bets.length <= 6) {
    for (const l of bets) {
      const b = parseTgPost([...rest, l].join('\n'), post.at, list, ch.rules || {});
      if (b.kind !== 'bet' || !b.pick && !/Total/.test(b.market) || seen.has(key(b))) continue;
      seen.add(key(b));
      found.push({ bet: b, text: l, slip: null });
    }
  }
  let k = 0;
  for (const f of found.slice(0, 5)) {
    const id = post.id * 1000 + ++k;
    await savePost(handle, { id, at: post.at, text: f.text, photos: [] }, '', f.bet, true);
    await pool.query(`UPDATE tg_posts SET part_of = $3, read_by = 'slip', is_live = $4 WHERE handle = $1 AND post_id = $2`, [handle, id, post.id, placedLive(f.bet.match.id, post.at, ctx.feed)]);
    if (f.slip) await applySlip(handle, id, f.slip);
  }
}

/** Text-only posts the reader has to read: up to 5 in one request (photos are read one by one). */
async function prereadTexts(ctx: Ctx, posts: PagePost[]): Promise<void> {
  const need = posts.filter((p) => !p.photos.length && !p.poll && p.text.trim()).filter((p) => {
    const cap = parseTgPost(p.text, p.at, ctx.list, ctx.ch.rules || {});
    return !surelyNotTip(p.text, cap) && !(templateTrusted(ctx.ch.template) && fullTip(cap));
  });
  for (let i = 0; i + 1 < need.length; i += 5) {
    const chunk = need.slice(i, i + 5);
    if (chunk.length < 2) break;
    const got = await aiReadBatch(chunk.map((p) => p.text), profileHint(ctx.ch.profile), ctx.examples);
    if (got) chunk.forEach((p, k) => ctx.pre.set(p.id, got[k]));
  }
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** A channel often posts the same tip twice (a repost, a reply with the same ticket): the later one is «Повтор», so stats count it once. */
async function repeatOf(handle: string, post: PagePost, p: TgParsed, slip?: Slip | null, slipId?: string | null): Promise<TgParsed> {
  const prev = await pool.query<{ post_id: number; text: string; kind: string; match_id: string | null; market: string | null; pick: string | null; reason: string | null; odds: string | null; slip_id: string | null; stake: string | null }>(
    `SELECT post_id, text, kind, match_id, market, pick, reason, odds, slip_id, stake FROM tg_posts WHERE handle = $1 AND post_id < $2 AND posted_at > $3::timestamptz - interval '2 days' AND (reason IS DISTINCT FROM 'Повтор') ORDER BY post_id DESC LIMIT 30`,
    [handle, post.id, post.at]);
  const t = norm(post.text);
  const same = prev.rows.find((r) => {
    // the bookmaker's id of the bet settles it: the same id is the same bet, another id is another bet
    if (slipId && r.slip_id) return r.kind === 'bet' && r.slip_id === slipId;
    // a slip we could not tie to a match, but the same money at the same odds as a tip of the channel: that tip posted again
    const loose = p.kind === 'unknown' || (p.kind === 'bet' && p.match.id.startsWith('tg:'));
    if (loose && p.odds != null && slip?.stake && r.kind === 'bet' && r.odds != null && r.stake != null
      && Math.abs(Number(r.odds) - p.odds) < 0.015 && Math.abs(Number(r.stake) - slip.stake) <= Math.max(1, slip.stake * 0.01)) return true;
    // the same pick on the same match: the same market, or the same odds (one bet shown on a share card and on the bookmaker's slip)
    if (p.kind === 'bet') {
      if (r.kind !== 'bet') return false;
      // the same pick on the same map at other odds is one more bet (the admin adds to the tip later in the match), not a repeat
      const otherOdds = p.odds != null && r.odds != null && Math.abs(Number(r.odds) - p.odds) >= 0.015;
      if (r.match_id === p.match.id && r.pick === p.pick && r.market === p.market) return !otherOdds;
      // the same team at the same odds within two days — whatever the two slips call the match or the market
      const a = normalizeTeam(r.pick || ''), b = normalizeTeam(p.pick || '');
      const samePick = !!a && !!b && (a === b || (Math.min(a.length, b.length) >= 4 && (a.includes(b) || b.includes(a))));
      return samePick && p.odds != null && r.odds != null && Math.abs(Number(r.odds) - p.odds) < 0.015;
    }
    if (p.kind === 'unknown' && p.match) return r.kind === 'unknown' && r.match_id === p.match.id && r.reason === p.reason;
    return t.length >= 12 && norm(r.text) === t;
  });
  if (!same) return p;
  // posted again with the channel's mark («✅✅✅ Баланс марафона…»): its result goes to the first post
  const mark = same.kind === 'bet' ? resultMark(post.text) ?? ownMark(post.text) : null;
  if (mark && !(slip && slip.status !== 'pending')) {
    await pool.query(`UPDATE tg_posts SET result = $3 WHERE handle = $1 AND post_id = $2 AND kind = 'bet' AND fixed_by IS NULL`, [handle, same.post_id, mark]);
    return { kind: 'other', reason: 'Результат', repeatOf: same.post_id };
  }
  // the same tip again with its result on the slip (won / lost): the result goes to the first post, this one is «Результат»
  if (p.kind === 'bet' && slip && (slip.status === 'won' || slip.status === 'lost' || slip.status === 'cashout' || slip.status === 'void')) {
    await applySlip(handle, same.post_id, slip, true, true);
    return { kind: 'other', reason: 'Результат', repeatOf: same.post_id };
  }
  return { kind: 'other', reason: 'Повтор', repeatOf: same.post_id };
}

/** Tips read before OCR took the money (or by a reader that missed it): the stake from the OCR text already saved — no new read. */
export async function moneyFromOcr(): Promise<number> {
  const { rows } = await pool.query<{ handle: string; post_id: number; ocr: string }>(
    `SELECT handle, post_id, ocr FROM tg_posts WHERE kind = 'bet' AND ocr IS NOT NULL AND ocr ~* '(сумм?а ставки|stake)' AND fixed_by IS NULL
      AND (stake IS NULL OR read_by IS DISTINCT FROM 'ai') AND posted_at > now() - interval '14 days' ORDER BY posted_at DESC LIMIT 50`);
  let n = 0;
  for (const r of rows) {
    const s0 = slipFromOcr(r.ocr);
    if (!s0 || !s0.currency) continue;
    await applySlip(r.handle, r.post_id, { status: s0.status, stake: s0.stake, currency: s0.currency, payout: s0.payout, odds: s0.odds }, true);
    n++;
  }
  // a slip with both numbers saved: its payout ÷ stake is the odds
  await pool.query(`UPDATE tg_posts SET odds = round(payout / stake, 2) WHERE kind = 'bet' AND fixed_by IS NULL AND stake > 0 AND payout > stake
      AND COALESCE(slip, '') NOT IN ('cashout', 'void') AND payout / stake BETWEEN 1.01 AND 50 AND (odds IS NULL OR abs(odds - payout / stake) > 0.05)`);
  return n;
}

/** A tip the admin sorted (made a tip, or set its result) whose slip money was never read — a reader skipped it, or it was «Інфо» first:
 *  OCR reads its screenshots now and the money goes in (the admin's result and odds stay). Each post is tried once a run. */
const moneyTried = new Set<string>();
export async function fillSortedMoney(handle?: string, postId?: number): Promise<number> {
  const { rows } = await pool.query<{ handle: string; post_id: number; photos: string[] }>(
    `SELECT handle, post_id, photos FROM tg_posts WHERE kind = 'bet' AND stake IS NULL AND photos IS NOT NULL AND cardinality(photos) > 0 AND part_of IS NULL
       AND ${handle ? 'handle = $1 AND post_id = $2' : "fixed_by IS NOT NULL AND posted_at > now() - interval '14 days'"} ORDER BY posted_at DESC LIMIT 5`, handle ? [handle, postId] : []);
  let n = 0;
  for (const r of rows) {
    const key = `${r.handle}/${r.post_id}`;
    if (!handle && moneyTried.has(key)) continue;
    moneyTried.add(key);
    for (const url of r.photos.slice(0, 2)) {
      const s0 = slipFromOcr(await ocrImage(url).catch(() => ''));
      if (!s0?.stake) continue;
      await applySlip(r.handle, r.post_id, { status: s0.status, stake: s0.stake, currency: s0.currency, payout: s0.payout, odds: s0.odds }, true);
      n++;
      break;
    }
  }
  return n;
}

/** One post read again from what is saved (its text and screenshots), the admin's sorting dropped. */
export async function rereadPost(handle: string, postId: number): Promise<boolean> {
  const r = (await pool.query<{ posted_at: string; text: string | null; photos: string[] | null; reply_to: number | null; part_of: number | null }>('SELECT posted_at, text, photos, reply_to, part_of FROM tg_posts WHERE handle = $1 AND post_id = $2', [handle, postId])).rows[0];
  if (!r) return false;
  if (r.part_of) return rereadPost(handle, r.part_of); // a second bet of a post: the whole post is read again
  const ctx = await channelCtx(handle, undefined);
  if (!ctx) return false;
  await pool.query(`UPDATE tg_posts SET fixed_by = NULL, ai_wrong = false, read_wrong = NULL, checked_by = NULL, checked_at = NULL, photos = NULL WHERE handle = $1 AND post_id = $2`, [handle, postId]);
  await handlePost(ctx, { id: postId, at: new Date(r.posted_at).toISOString(), text: r.text || '', photos: r.photos || [], ...(r.reply_to ? { replyTo: r.reply_to } : {}) }, true);
  await settleTgTips().catch(() => 0);
  return true;
}

/** A settled slip without a tip in it: the channel's tip (≤ 3 days before) on the same teams or at the same odds gets its result and money. */
async function resultSlip(handle: string, post: PagePost, tip: AiTip, slip: Slip, text = '', slipId: string | null = null): Promise<TgParsed | null> {
  const { rows } = await pool.query<{ post_id: number; team1: string | null; team2: string | null; pick: string | null; odds: string | null; stake: string | null; slip_id: string | null }>(
    `SELECT post_id, team1, team2, pick, odds, stake, slip_id FROM tg_posts WHERE handle = $1 AND post_id < $2 AND kind = 'bet' AND posted_at > $3::timestamptz - interval '3 days' ORDER BY post_id DESC LIMIT 20`,
    [handle, post.id, post.at]);
  // the bookmaker's id on both slips: exactly that tip (and no other one when the ids differ)
  const byId = slipId ? rows.find((r) => r.slip_id === slipId) : undefined;
  if (byId) { await applySlip(handle, byId.post_id, slip, true, true); return { kind: 'other', reason: 'Результат', repeatOf: byId.post_id }; }
  if (slipId) for (let i = rows.length - 1; i >= 0; i--) if (rows[i].slip_id && rows[i].slip_id !== slipId) rows.splice(i, 1);
  // the same stake at the same odds (a won slip shows both): that tip
  const byMoney = slip.stake && tip.odds ? rows.find((r) => r.stake != null && Math.abs(Number(r.stake) - slip.stake!) < 0.01 && r.odds != null && Math.abs(Number(r.odds) - Number(tip.odds)) < 0.011) : undefined;
  if (byMoney) { await applySlip(handle, byMoney.post_id, slip, true, true); return { kind: 'other', reason: 'Результат', repeatOf: byMoney.post_id }; }
  const names = [tip.team1, tip.team2, tip.pick].filter((x): x is string => !!x);
  const low = text.toLowerCase(), named = (n: string | null) => !!n && n.length >= 3 && low.includes(n.toLowerCase());
  const hit = rows.find((r) => names.some((n) => sameName(n, r.team1 || '') || sameName(n, r.team2 || '')))
    ?? rows.find((r) => named(r.team1) && named(r.team2)) // OCR text of the slip: both teams of the tip in it
    ?? (tip.odds ? rows.find((r) => r.odds != null && Math.abs(Number(r.odds) - Number(tip.odds)) < 0.011) : undefined);
  if (!hit) return null;
  await applySlip(handle, hit.post_id, slip, true, true);
  return { kind: 'other', reason: 'Результат', repeatOf: hit.post_id };
}

/** A stake 10× above or below the channel's usual one (5+ slips in that currency): why it is doubtful, or null. */
export function oddStake(stake: number, usual: number | null, currency: string): string | null {
  if (!(stake > 0) || !usual || !(usual > 0)) return null;
  if (stake < usual * 10 && stake * 10 > usual) return null;
  const n = (v: number) => v.toLocaleString('uk-UA', { maximumFractionDigits: 2 });
  return `Сума ${n(stake)} ${currency} — у 10+ разів ${stake > usual ? 'більша' : 'менша'}, ніж зазвичай у каналу (${n(usual)})`;
}
/** «Дивна сума»: a misread stake or a made-up slip shows in the queue as «Сумнівно». */
async function markOddStake(handle: string, postId: number): Promise<void> {
  const r = (await pool.query<{ stake: number | null; currency: string | null; usual: number | null }>(
    `SELECT p.stake::float AS stake, p.currency, (SELECT CASE WHEN count(*) >= 5 THEN percentile_cont(0.5) WITHIN GROUP (ORDER BY o.stake) END FROM tg_posts o
        WHERE o.handle = p.handle AND o.currency = p.currency AND o.kind = 'bet' AND o.stake > 0 AND o.post_id <> p.post_id)::float AS usual
       FROM tg_posts p WHERE p.handle = $1 AND p.post_id = $2 AND p.kind = 'bet' AND p.doubt IS NULL AND p.fixed_by IS NULL`, [handle, postId])).rows[0];
  const why = r?.stake && r.currency ? oddStake(r.stake, r.usual, r.currency) : null;
  if (why) await pool.query('UPDATE tg_posts SET doubt = $3 WHERE handle = $1 AND post_id = $2 AND doubt IS NULL', [handle, postId, why]);
}

/** The slip's money and, when it shows one, its result (won → Win, lost → Loss, returned/sold → Void) on a tip. */
async function applySlip(handle: string, postId: number, slip: Slip, keepMoney = false, fromLater = false): Promise<void> {
  const res = slip.status === 'won' ? 'Win' : slip.status === 'lost' ? 'Loss' : slip.status === 'void' || slip.status === 'cashout' ? 'Void' : null;
  await pool.query(
    `UPDATE tg_posts SET slip = CASE WHEN $9 AND slip IS NOT NULL THEN slip ELSE $3 END, -- a post keeps what its own slip shows («очікується»); the result comes from the later one
        stake = CASE WHEN $7 AND stake IS NOT NULL THEN stake ELSE COALESCE($4, stake) END,
        -- the channel's own currency, set by the admin (a site's coins are roubles): always that one
        currency = CASE WHEN $7 AND currency IS NOT NULL THEN currency ELSE COALESCE((SELECT ch.profile->>'currency' FROM tg_channels ch WHERE ch.handle = $1), $5, currency,
          -- the slip's sum came without its sign (OCR lost «₽»): the channel's one currency, when it always uses one
          CASE WHEN COALESCE($4, stake) IS NOT NULL THEN (SELECT c.currency FROM tg_posts c WHERE c.handle = $1 AND c.currency IS NOT NULL
            GROUP BY c.currency HAVING count(*) >= 3 AND count(*) >= 0.9 * (SELECT count(*) FROM tg_posts a WHERE a.handle = $1 AND a.currency IS NOT NULL)) END) END,
        payout = COALESCE($6, payout),
        -- the slip's payout ÷ stake is the bet's real odds: a number read elsewhere («+4.5» of a handicap) gives way to it
        odds = CASE WHEN fixed_by IS NULL AND $10::numeric IS NOT NULL AND (odds IS NULL OR abs(odds - $10::numeric) > 0.05) THEN $10::numeric ELSE odds END,
        result = CASE WHEN fixed_by IS NULL AND $8::text IS NOT NULL THEN $8 ELSE result END
      WHERE handle = $1 AND post_id = $2 AND kind = 'bet'`,
    [handle, postId, slip.status, slip.stake, slip.currency, slip.payout, keepMoney, res, fromLater, fromLater ? null : slip.odds ?? null]);
}

/** New post → insert; a post saved before we read screenshots (photos IS NULL) → photos + OCR, re-parsed unless an admin sorted it. */
async function savePost(handle: string, post: PagePost, ocr: string, p: TgParsed, backfill = false): Promise<void> {
  const m = 'match' in p ? p.match : undefined;
  const vals = [handle, post.id, post.at, post.text.slice(0, 4000), p.kind, 'reason' in p ? p.reason ?? null : null, m?.game ?? null, m?.id ?? null, m?.team1 ?? null, m?.team2 ?? null,
    p.kind === 'bet' ? p.market : null, p.kind === 'bet' ? p.pick : null, p.kind === 'other' ? null : (p.odds ?? null), post.photos, ocr || null];
  await pool.query(
    `INSERT INTO tg_posts(handle, post_id, posted_at, text, kind, reason, game, match_id, team1, team2, market, pick, odds, photos, ocr)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (handle, post_id) DO ${backfill ? `UPDATE SET photos = EXCLUDED.photos, ocr = EXCLUDED.ocr, text = EXCLUDED.text,
       kind = CASE WHEN tg_posts.fixed_by IS NULL THEN EXCLUDED.kind ELSE tg_posts.kind END,
       reason = CASE WHEN tg_posts.fixed_by IS NULL THEN EXCLUDED.reason ELSE tg_posts.reason END,
       game = CASE WHEN tg_posts.fixed_by IS NULL THEN EXCLUDED.game ELSE tg_posts.game END,
       match_id = CASE WHEN tg_posts.fixed_by IS NULL THEN EXCLUDED.match_id ELSE tg_posts.match_id END,
       team1 = CASE WHEN tg_posts.fixed_by IS NULL THEN EXCLUDED.team1 ELSE tg_posts.team1 END,
       team2 = CASE WHEN tg_posts.fixed_by IS NULL THEN EXCLUDED.team2 ELSE tg_posts.team2 END,
       market = CASE WHEN tg_posts.fixed_by IS NULL THEN EXCLUDED.market ELSE tg_posts.market END,
       pick = CASE WHEN tg_posts.fixed_by IS NULL THEN EXCLUDED.pick ELSE tg_posts.pick END,
       odds = CASE WHEN tg_posts.fixed_by IS NULL THEN EXCLUDED.odds ELSE tg_posts.odds END,
       result = CASE WHEN tg_posts.fixed_by IS NULL THEN NULL ELSE tg_posts.result END, score = CASE WHEN tg_posts.fixed_by IS NULL THEN NULL ELSE tg_posts.score END,
       slip = CASE WHEN tg_posts.fixed_by IS NULL THEN NULL ELSE tg_posts.slip END` : 'NOTHING'}`,
    vals,
  );
}

/** Posts the channel changed since we read them (text differs) are read again; posts gone from the page between its first and last → «видалено». */
async function markEditedAndDeleted(handle: string, posts: PagePost[], lastId: number): Promise<void> {
  if (!posts.length) return;
  const ids = posts.map((p) => p.id), lo = Math.min(...ids), hi = Math.min(Math.max(...ids), lastId);
  const saved = (await pool.query<{ post_id: number; text: string }>('SELECT post_id, text FROM tg_posts WHERE handle = $1 AND post_id = ANY($2::int[]) AND photos IS NOT NULL AND fixed_by IS NULL', [handle, ids])).rows;
  const changed = saved.filter((r) => { const p = posts.find((x) => x.id === r.post_id); return p && r.text && norm(p.text) !== norm(r.text); }).map((r) => r.post_id);
  if (changed.length) await pool.query('UPDATE tg_posts SET photos = NULL, edited_at = now() WHERE handle = $1 AND post_id = ANY($2::int[])', [handle, changed]);
  if (hi > lo) await pool.query('UPDATE tg_posts SET deleted_at = now() WHERE handle = $1 AND post_id BETWEEN $2 AND $3 AND NOT (post_id = ANY($4::int[])) AND deleted_at IS NULL', [handle, lo, hi, ids]);
}

/** Read one channel now: new posts → parsed → saved. Returns how many posts were new. */
const busy = new Set<string>();
/** A running «Перечитати» / first read of a new channel: posts to read and read so far (progress in the admin). */
export const progress = new Map<string, { total: number; done: number; kind: 'reread' | 'add' | 'collect' | 'archive' }>();

/** Reads the channel until every saved post is re-read (8 a pass), not waiting for the next 10-minute pass. */
export async function rereadChannel(handle: string, total: number): Promise<void> {
  progress.set(handle, { total, done: 0, kind: 'reread' });
  try {
    for (let i = 0; i < 12; i++) {
      const before = progress.get(handle)?.done ?? 0;
      await collectChannel(handle);
      const pr = progress.get(handle);
      if (!pr || pr.done === before) break; // nothing left on the channel's page (older posts are no longer there to read)
    }
    if (progress.get(handle)) progress.get(handle)!.done = progress.get(handle)!.total;
    await settleTgTips().catch(() => 0);
  } finally { progress.delete(handle); }
}

/** A channel just added: its page is read in the background (≈6 s a post with the AI reader), the admin sees the progress. */
export async function firstRead(handle: string): Promise<void> {
  progress.set(handle, { total: 20, done: 0, kind: 'add' });
  try {
    const page = await fetchChannelPage(handle).catch(() => null);
    if (page) progress.set(handle, { total: Math.max(1, page.posts.filter((p) => p.text || p.photos.length).length), done: 0, kind: 'add' });
    await collectChannel(handle);
    await settleTgTips().catch(() => 0);
  } finally { progress.delete(handle); }
}

export async function collectChannel(handle: string, cands?: TgCandidate[]): Promise<number> {
  if (busy.has(handle)) return 0; // a pass on this channel is already reading it
  busy.add(handle);
  try { return await collectChannel1(handle, cands); } finally { busy.delete(handle); }
}
interface Ctx { handle: string; ch: { last_post_id: number; game: string; rules: TgRules; profile: Profile; template: Template }; list: TgCandidate[]; feed: FeedMatch[]; examples: string; pre: Map<number, AiRead> }
type Profile = { bookmakers?: Record<string, number>; markets?: Record<string, number> };

/** What the channel usually posts, for the reader: «slips of BC.GAME; mostly map winners». */
function profileHint(p: Profile): string {
  const top = (o?: Record<string, number>) => Object.entries(o || {}).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k]) => k);
  const b = top(p.bookmakers), m = top(p.markets);
  return [b.length ? `its slips are usually from ${b.join(', ')}` : '', m.length ? `its usual markets: ${m.join(', ')}` : ''].filter(Boolean).join('; ');
}

/** One post: read (AI / OCR), parsed, saved; its tip checked against our feed (live, odds) and its slip applied. */
async function handlePost(ctx: Ctx, post: PagePost, backfill: boolean): Promise<void> {
  const { handle, ch, list, feed } = ctx;
  let afterEnd: string | null = null;
  if (post.poll && !post.photos.length) { await savePost(handle, post, '', { kind: 'other', reason: 'Опитування' }, backfill); return; }
  const rd = await readPost(ctx, post);
  const { ocr, full, ai, slip, tip } = rd;
  let parsed: TgParsed = rd.parsed ?? (ai && !full ? { kind: 'other' } : parseTgPost(full, post.at, list, ch.rules || {}));
  // a text tip the reader read: did the parser alone read the caption the same? (a channel whose template it knows skips the reader later)
  if (rd.readBy === 'ai' && !post.photos.length && tip) {
    const cap = parseTgPost(post.text, post.at, list, ch.rules || {});
    if (fullTip(cap) || parsed.kind === 'bet') await countTemplate(handle, fullTip(cap) && sameTip(cap, parsed));
  }
  // a results summary («вчора 5/6»): kept as the channel's claim, compared with our results in the sheet
  if (tip?.report && (tip.report.won != null || tip.report.total != null) && !tip.isTip) parsed = { kind: 'other', reason: 'Підсумок' };
  // map totals / handicaps in rounds: the match from the parser, the market from the answer
  if (tip?.isTip) parsed = roundsMarket(parsed, tip);
  // an express: every leg is read like a single, the bet is won when all legs are
  let legs: Leg[] | null = null;
  if (tip?.isTip && tip.market === 'express' && tip.legs?.length) {
    legs = tip.legs.map((l) => {
      const p1 = parseTgPost(aiLine({ ...l, isTip: true, game: tip.game }), post.at, list, ch.rules || {});
      const m = 'match' in p1 ? p1.match : undefined;
      return { team1: m?.team1 || l.team1 || '', team2: m?.team2 || l.team2 || '', market: p1.kind === 'bet' ? p1.market : 'Match Winner', pick: p1.kind === 'bet' ? p1.pick : l.pick || null, odds: l.odds ?? null, matchId: m?.id ?? null };
    }).filter((l) => l.team1 && l.team2);
    if (legs.length >= 2) parsed = { kind: 'bet', match: { id: `tg:express:${handle}:${post.id}`, game: tip.game === 'dota2' ? 'dota2' : 'cs2', team1: 'Експрес', team2: `${legs.length} ${legs.length < 5 ? 'події' : 'подій'}`, start: post.at }, market: 'Express', pick: '', odds: tip.odds ?? null };
    else legs = null;
  }
  // the channel's game is its usual one, not a filter: a post that read as the other game is first read again against the channel's
  // own game's matches (Spirit, Liquid… play both); only when nothing there fits is the other game's tip kept, as that game's
  if (!gameOk(ch.game, parsed) && !legs) {
    const own = parseTgPost(full, post.at, list.filter((m) => m.game === ch.game), ch.rules || {});
    if (own.kind === 'bet') parsed = own;
  }
  // the slip's own id, and one bet joining two conditions (not settled yet)
  const ocrAllText = [rd.ocrRaw || '', ...(rd.ocrBy?.values() || [])].join('\n');
  const digits = (x?: string | null) => (x || '').replace(/\D/g, '');
  const slipId = (/^\d{6,20}$/.test(digits(tip?.betId)) ? digits(tip?.betId) : null) ?? slipIdOf(ocrAllText) ?? slipIdOf(post.text);
  const combo = parsed.kind === 'bet' || tip?.isTip ? (tip?.combo?.trim() || comboOf(ocrAllText)) : null;
  // a tip with no match found: the opponent by its logo, or the match of the channel's previous tip (a series of posts on one match)
  if (!legs && ((parsed.kind === 'unknown' && /^Матч не знайдено/.test(parsed.reason)) || (parsed.kind === 'other' && !parsed.reason && tip?.isTip)) && (tip?.isTip || slip)) {
    parsed = (await opponentByLogo(ctx, post, parsed, tip ?? null)) ?? (await fromPrevTip(ctx, post, parsed, tip ?? null)) ?? parsed;
  }
  if (combo && parsed.kind === 'bet' && !legs) parsed = { kind: 'unknown', reason: `${combo.slice(0, 80)} — такі ставки поки не рахуємо`, match: parsed.match, odds: parsed.odds };
  // two readers read a slip with money on it differently: the admin decides
  if (tip?.doubt && (parsed.kind === 'bet' || tip.isTip)) parsed = { kind: 'unknown', reason: 'Моделі прочитали квиток по-різному', match: 'match' in parsed ? parsed.match : undefined, odds: 'odds' in parsed ? parsed.odds : undefined };
  // our odds for the pick when the match is in the feed: a tip far above them (≥ 15 %) is marked; 2.5 times off is a misread — the admin looks
  const pm = parsed.kind === 'bet' ? parsed.match.id : null, fm = pm ? feed.find((x) => x.id === pm) : undefined;
  const ourOdds = fm && parsed.kind === 'bet' && parsed.market === 'Match Winner' && parsed.pick ? (sameName(parsed.pick, fm.team1) ? fm.coeff1 : sameName(parsed.pick, fm.team2) ? fm.coeff2 : null) : null;
  if (parsed.kind === 'bet' && ourOdds && parsed.odds && (parsed.odds > ourOdds * 2.5 || parsed.odds * 2.5 < ourOdds))
    parsed = { kind: 'unknown', reason: `Коефіцієнт ${parsed.odds} не схожий на справжній (у нас ${ourOdds})`, match: parsed.match, odds: parsed.odds };
  parsed = await repeatOf(handle, post, parsed, slip, slipId);
  // a reply to a tip of the channel («✅✅✅», a won slip): the result and the money go to exactly that tip
  let replyMark: 'Win' | 'Loss' | 'Void' | null = null;
  if (post.replyTo && parsed.kind !== 'bet') {
    const parent = (await pool.query<{ kind: string }>('SELECT kind FROM tg_posts WHERE handle = $1 AND post_id = $2', [handle, post.replyTo])).rows[0];
    if (parent?.kind === 'bet') {
      replyMark = slip && slip.status !== 'pending' ? null : resultMark(post.text);
      if ((slip && slip.status !== 'pending') || replyMark) parsed = { kind: 'other', reason: 'Результат', repeatOf: post.replyTo };
    }
  }
  // an edited tip: the line the channel added («✅ зашло», «❌») is its result
  const before = backfill && parsed.kind === 'bet' ? (await pool.query<{ text: string | null; edited_at: string | null }>('SELECT text, edited_at FROM tg_posts WHERE handle = $1 AND post_id = $2', [handle, post.id])).rows[0] : undefined;
  const added = before?.edited_at && before.text ? post.text.split('\n').filter((l) => l.trim() && !before.text!.includes(l.trim())).join(' ') : '';
  // a channel that marks its won tips (✔️ on the tip itself): the marks of the post are its result
  const editMark = (added ? resultMark(added) : null) ?? (parsed.kind === 'bet' && (ch.rules?.marks === 'wins' || ch.rules?.marks === 'both') ? ownMark(post.text) : null);
  // a settled slip the reader did not take for a tip («Выиграна · Ординар … 243 USDT»): the result and the money of the tip it belongs to
  if (parsed.kind === 'other' && !parsed.reason && slip && slip.status !== 'pending') parsed = await resultSlip(handle, post, tip ?? { isTip: false }, slip, full, slipId) ?? parsed;
  await savePost(handle, post, ocr, parsed, backfill);
  const raw = tip ? Object.fromEntries(Object.entries(tip).filter(([k]) => !['by', 'byId', 'doubt', 'alt', 'altBy'].includes(k))) : null;
  await pool.query('UPDATE tg_posts SET ai_alt = $3 WHERE handle = $1 AND post_id = $2', [handle, post.id, tip?.alt ? JSON.stringify({ ...tip.alt, by: tip.altBy, firstBy: tip.by }) : null]).catch(() => {});
  await pool.query('UPDATE tg_posts SET ai_raw = $3, ai_by = $4, read_by = $5, img_hash = COALESCE($6, img_hash), ai_wrong = false WHERE handle = $1 AND post_id = $2 AND fixed_by IS NULL',
    [handle, post.id, raw ? JSON.stringify(raw) : null, rd.readBy === 'ai' ? tip?.byId ?? null : null, rd.readBy, rd.hash ?? null]);
  if (tip?.report && parsed.kind === 'other' && parsed.reason === 'Підсумок') await pool.query('UPDATE tg_posts SET claim = $3 WHERE handle = $1 AND post_id = $2', [handle, post.id, JSON.stringify(tip.report)]);
  await pool.query('UPDATE tg_posts SET slip_id = $3 WHERE handle = $1 AND post_id = $2', [handle, post.id, slipId]).catch(() => {});
  if (parsed.kind === 'bet') {
    // posted during the match: the score then; posted (just now) when the match was already over — doubtful
    const fl = feed.find((x) => x.id === parsed.match.id);
    const liveScore = fl && fl.status === 'live' && fl.score1 != null && fl.score2 != null && !backfill ? `${fl.score1}:${fl.score2}` : null;
    if (liveScore) await pool.query('UPDATE tg_posts SET live_score = $3 WHERE handle = $1 AND post_id = $2', [handle, post.id, liveScore]);
    if (fl?.status === 'finished' && !backfill && Date.now() - Date.parse(post.at) < 15 * 60_000 && Date.parse(post.at) > Date.parse(fl.start) + 30 * 60_000)
      afterEnd = `Пост вийшов, коли матч уже закінчився${fl.score1 != null ? ` (${fl.score1}:${fl.score2})` : ''}`;
  }
  if (parsed.kind === 'bet') {
    const high = !!(ourOdds && parsed.odds && parsed.odds > ourOdds * 1.15);
    await pool.query('UPDATE tg_posts SET legs = $3, is_live = $4, our_odds = $5, odds_high = $6, our_result = NULL, mismatch = false, settled_by = NULL WHERE handle = $1 AND post_id = $2 AND fixed_by IS NULL',
      [handle, post.id, legs ? JSON.stringify(legs) : null, placedLive(parsed.match.id, post.at, feed), ourOdds ?? null, high]);
    // what the channel posts, for the next reads
    const mk = parsed.market.replace(/\d+(\.\d+)?/g, 'N').replace(/[+-]/g, '');
    await pool.query(`UPDATE tg_channels SET profile = jsonb_set(jsonb_set(profile, '{markets}', COALESCE(profile->'markets', '{}'::jsonb) || jsonb_build_object($2::text, COALESCE((profile->'markets'->>$2)::int, 0) + 1)),
        '{bookmakers}', COALESCE(profile->'bookmakers', '{}'::jsonb) || CASE WHEN $3::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object($3::text, COALESCE((profile->'bookmakers'->>$3)::int, 0) + 1) END) WHERE handle = $1`,
      [handle, mk, bookName(tip?.bookmaker)]).catch(() => {});
  }
  await noteCandidates(handle, post.text).catch(() => {});
  if (post.replyTo) await pool.query('UPDATE tg_posts SET reply_to = $3 WHERE handle = $1 AND post_id = $2', [handle, post.id, post.replyTo]);
  if (parsed.kind === 'other' && parsed.reason === 'Результат' && post.replyTo && parsed.repeatOf === post.replyTo) {
    if (slip && slip.status !== 'pending') await applySlip(handle, post.replyTo, slip, true, true);
    else if (replyMark) await pool.query(`UPDATE tg_posts SET result = $3 WHERE handle = $1 AND post_id = $2 AND kind = 'bet' AND fixed_by IS NULL`, [handle, post.replyTo, replyMark]);
  }
  if (editMark && parsed.kind === 'bet') await pool.query(`UPDATE tg_posts SET result = $3 WHERE handle = $1 AND post_id = $2 AND fixed_by IS NULL`, [handle, post.id, editMark]);
  if (parsed.kind === 'bet') {
    // what else read this tip: the caption alone, the slip by OCR, the money — a disagreement makes it «Сумнівно» (it shows in the queue)
    const ocrText = rd.ocrRaw || (rd.readBy === 'ocr' || rd.readBy === 'slip' || rd.readBy === 'caption' ? [...(rd.ocrBy?.values() || [])].join('\n') : '');
    const doubt = [doubtOf(parsed, parseTgPost(post.text, post.at, list, ch.rules || {}), ocrText ? slipBet(ocrText, post.at, list) : null, tip ?? null, ocrText ? slipFromOcr(ocrText) : null), afterEnd].filter(Boolean).join('; ') || null;
    const book = bookName(tip?.bookmaker) || bookmakerOf(`${ocrText}\n${post.text}`);
    await pool.query('UPDATE tg_posts SET doubt = $3, bookmaker = $4 WHERE handle = $1 AND post_id = $2 AND fixed_by IS NULL', [handle, post.id, doubt, book]);
    if (book && !tip?.bookmaker) await pool.query(`UPDATE tg_channels SET profile = jsonb_set(profile, '{bookmakers}', COALESCE(profile->'bookmakers', '{}'::jsonb) || jsonb_build_object($2::text, COALESCE((profile->'bookmakers'->>$2)::int, 0) + 1)) WHERE handle = $1`, [handle, book]).catch(() => {});
  }
  if (parsed.kind === 'bet' && !post.poll) await saveExtras(ctx, post, parsed, rd.ocrBy, tip).catch((e) => console.warn('[tg] extras:', (e as Error).message));
  if (slip && parsed.kind === 'bet') { await applySlip(handle, post.id, slip); await markOddStake(handle, post.id).catch(() => {}); }
  // «Результат»: the post shows its own slip (won / lost), the tip and its money stay counted once — on the first post
  else if (slip && parsed.kind === 'other' && parsed.reason === 'Результат') await pool.query('UPDATE tg_posts SET slip = $3, stake = $4, currency = $5, payout = $6 WHERE handle = $1 AND post_id = $2', [handle, post.id, slip.status, slip.stake, slip.currency, slip.payout]);
  const pr = progress.get(handle);
  if (pr) pr.done = Math.min(pr.total, pr.done + 1);
}

async function channelCtx(handle: string, cands: TgCandidate[] | undefined, since?: string): Promise<Ctx | null> {
  const ch = (await pool.query<Ctx['ch']>('SELECT last_post_id, game, rules, profile, template FROM tg_channels WHERE handle = $1', [handle])).rows[0];
  if (!ch) return null;
  return { handle, ch, list: cands && !since ? cands : await tgCandidates(since), feed: feedMatches(), examples: await channelExamples(handle), pre: new Map() };
}

/** A read of the channel page failed: counted; the 3rd failure in a row goes to «Помилки сервера». */
async function readFailed(handle: string, msg: string): Promise<void> {
  const r = (await pool.query<{ fails: number }>('UPDATE tg_channels SET checked_at = now(), error = $2, fails = fails + 1 WHERE handle = $1 RETURNING fails', [handle, msg.slice(0, 300)])).rows[0];
  if (r && r.fails === 3) recordServerError('process', `[tg] @${handle} не читається 3 рази поспіль: ${msg}`, '', `/telegram/${handle}`);
}

async function collectChannel1(handle: string, cands?: TgCandidate[]): Promise<number> {
  const ch0 = (await pool.query<{ last_post_id: number }>('SELECT last_post_id FROM tg_channels WHERE handle = $1', [handle])).rows[0];
  if (!ch0) return 0;
  let page;
  try { page = await fetchChannelPage(handle); } catch (e) { await readFailed(handle, (e as Error).message); return 0; }
  if (!page.isPublic) { await readFailed(handle, 'Канал не знайдено або він приватний'); return 0; }
  const fresh = page.posts.filter((p) => p.id > ch0.last_post_id && (p.text || p.photos.length));
  await markEditedAndDeleted(handle, page.posts, ch0.last_post_id);
  // posts saved by an older reader (photos IS NULL): read again — own text (not a reply's quote), screenshots
  const older = page.posts.filter((p) => p.id <= ch0.last_post_id);
  const unread = older.length ? new Set((await pool.query<{ post_id: number }>('SELECT post_id FROM tg_posts WHERE handle = $1 AND photos IS NULL AND post_id = ANY($2::int[])', [handle, older.map((p) => p.id)])).rows.map((r) => r.post_id)) : new Set<number>();
  // re-reading is spread over passes (8 posts a pass, newest first) so a pass stays short
  const again = older.filter((p) => unread.has(p.id)).sort((a, b) => b.id - a.id).slice(0, 8);
  const todo = [...fresh, ...again].sort((a, b) => a.id - b.id);
  // a pass with posts to read shows its progress on the card too (a re-read / a first read already set theirs)
  const own = !progress.has(handle) && todo.length > 0;
  if (own) progress.set(handle, { total: todo.length, done: 0, kind: 'collect' });
  try {
    const oldest = todo.reduce((a, p) => (a && a < p.at ? a : p.at), '');
    const ctx = await channelCtx(handle, cands, unread.size ? oldest || undefined : undefined);
    if (ctx) { await prereadTexts(ctx, todo); for (const post of todo) await handlePost(ctx, post, post.id <= ch0.last_post_id); }
  } finally { if (own) progress.delete(handle); }
  const last = page.posts.reduce((a, p) => (p.id > a.id ? p : a), { id: ch0.last_post_id, at: '' } as { id: number; at: string });
  await pool.query(
    `UPDATE tg_channels SET title = COALESCE($2, title), subscribers = COALESCE($3, subscribers), checked_at = now(), error = NULL, fails = 0,
       last_post_id = GREATEST(last_post_id, $4), last_post_at = COALESCE($5::timestamptz, last_post_at) WHERE handle = $1`,
    [handle, page.title, page.subscribers, last.id, last.at || null],
  );
  return fresh.length;
}

/** «Підтягнути архів»: the pages before the oldest post we have (t.me/s/…?before=…), up to `pages` × ~20 posts, each read like a new one. */
export async function collectArchive(handle: string, pages = 5): Promise<number> {
  const min = Number((await pool.query<{ m: number | null }>('SELECT min(post_id) AS m FROM tg_posts WHERE handle = $1', [handle])).rows[0]?.m || 0);
  if (!min) return 0;
  const posts: PagePost[] = [];
  let before = min;
  for (let i = 0; i < pages && before > 1; i++) {
    const page = await fetchChannelPage(handle, before).catch(() => null);
    const got = (page?.posts || []).filter((p) => p.id < before && (p.text || p.photos.length || p.poll));
    if (!got.length) break;
    posts.push(...got);
    before = Math.min(...got.map((p) => p.id));
    await new Promise((ok) => setTimeout(ok, 1_500));
  }
  if (!posts.length) return 0;
  const sorted = posts.sort((a, b) => a.id - b.id);
  progress.set(handle, { total: sorted.length, done: 0, kind: 'archive' });
  try {
    const ctx = await channelCtx(handle, undefined, sorted[0].at);
    if (ctx) { await prereadTexts(ctx, sorted); for (const post of sorted) await handlePost(ctx, post, false); }
    await settleTgTips().catch(() => 0);
  } finally { progress.delete(handle); }
  return sorted.length;
}

/** A channel with no posts for 14 days is paused (not a test one the admin added): the reads would cost for nothing. */
export async function pauseSilent(): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE tg_channels SET paused = true, auto_paused = 'Без нових постів 14 днів' WHERE NOT paused AND last_post_at < now() - interval '14 days' AND created_at < now() - interval '1 day'`);
  return rowCount || 0;
}

/** Public links users added to «Telegram-групи» become channels (not blocked ones). */
export async function syncUserChannels(): Promise<void> {
  const { rows } = await pool.query<{ link: string; game: string | null; username: string | null }>(
    `SELECT g.link, g.game, u.username FROM telegram_groups g LEFT JOIN users u ON u.id = g.user_id WHERE g.moderation_status <> 'rejected' AND g.link <> ''`);
  for (const r of rows) {
    const h = publicHandle(r.link);
    if (!h) continue;
    await pool.query(`INSERT INTO tg_channels(handle, game, added_by) VALUES($1, 'both', $2) ON CONFLICT (handle) DO NOTHING`, [h, r.username ? `@${r.username}` : null]);
  }
}

/** Pending tips whose match has a series score in the history → Win / Loss. */
/** Results of the tips: our own check (series, maps, express legs) — see tgVerify. */
export async function settleTgTips(): Promise<number> {
  return verifyTips();
}

let running = false;
/** One pass: sync users' channels, read every channel that is not paused or blocked, settle tips. */
export async function tgCycle(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await syncUserChannels().catch(() => {});
    await pauseSilent().catch(() => 0);
    await loadReaderAccuracy();
    await moneyFromOcr().catch(() => 0);
    await fillSortedMoney().catch(() => 0);
    // posts read by OCR while every reader rested (3 days back): read again by the AI now that one is back
    if (readerReady()) await pool.query(`UPDATE tg_posts SET photos = NULL WHERE (handle, post_id) IN (SELECT handle, post_id FROM tg_posts
        WHERE read_by = 'ocr' AND fixed_by IS NULL AND photos IS NOT NULL AND posted_at > now() - interval '3 days'
        ORDER BY (kind IN ('bet', 'unknown') OR stake IS NOT NULL) DESC, posted_at DESC LIMIT 15)`).catch(() => {});
    const { rows } = await pool.query<{ handle: string }>(
      `SELECT c.handle FROM tg_channels c WHERE NOT c.paused AND NOT EXISTS (
         SELECT 1 FROM telegram_groups g WHERE g.moderation_status = 'rejected' AND lower(g.link) LIKE '%' || c.handle || '%') ORDER BY c.checked_at NULLS FIRST`);
    const cands = rows.length ? await tgCandidates() : [];
    for (const r of rows) {
      if (tme.limitedUntil > Date.now()) break; // t.me limits us: the rest wait for the next pass
      await collectChannel(r.handle, cands).catch((e) => console.warn(`[tg] ${r.handle}:`, (e as Error).message));
      await new Promise((ok) => setTimeout(ok, GAP_MS * (tme.limitedCount ? 3 : 1))); // after a limit, slower between channels
    }
    await psSettleOpen().catch((e) => console.warn('[tg] pandascore:', (e as Error).message));
    await settleTgTips().catch(() => {});
    await recordClosingOdds().catch((e) => console.warn('[tg] closing odds:', (e as Error).message));
    await tidyOld().catch(() => {});
    await checkRules().catch((e) => console.warn('[tg] rules check:', (e as Error).message));
  } finally { running = false; await closeOcr(); }
}

/** The closing odds of a tip's match: while the match is still ahead, the current price of the tip's own bet is kept (each pass);
 *  once it starts, the last one stays — the price just before the start, for CLV. The match winner from the feed's bookmakers;
 *  every other bet (handicaps, totals, a map, 2:0) — and the match winner the feed has no price for — from the predictor's
 *  prices of the match (OddsPapi, Polymarket, the channels' median). */
export async function recordClosingOdds(): Promise<number> {
  const ahead = feedMatches().filter((m) => m.status === 'upcoming' && Date.parse(m.start) - Date.now() < 36 * 3_600_000 && Date.parse(m.start) > Date.now());
  if (!ahead.length) return 0;
  const ids = ahead.map((m) => m.id);
  const { rows } = await pool.query<{ handle: string; post_id: number; match_id: string; market: string; pick: string | null }>(
    `SELECT handle, post_id, match_id, market, pick FROM tg_posts WHERE kind = 'bet' AND match_id = ANY($1::text[])`, [ids]);
  if (!rows.length) return 0;
  const priced = new Map((await pool.query<{ match_id: string; markets: { key: string; c: number | null }[] | null }>(
    'SELECT match_id, markets FROM predictions WHERE match_id = ANY($1::text[])', [ids]).catch(() => ({ rows: [] as never[] }))).rows.map((r) => [r.match_id, r.markets || []]));
  let n = 0;
  for (const r of rows) {
    const m = ahead.find((x) => x.id === r.match_id);
    if (!m) continue;
    let c = r.market === 'Match Winner' && r.pick ? (sameName(r.pick, m.team1) ? m.coeff1 : sameName(r.pick, m.team2) ? m.coeff2 : null) : null;
    if (!c) {
      const key = tipMarketKey(r.market, r.pick || '', m.team1, m.team2, (a, b) => sameName(a, b));
      c = key ? priced.get(r.match_id)?.find((x) => x.key === key)?.c ?? null : null;
    }
    if (!c || c <= 1) continue;
    await pool.query('UPDATE tg_posts SET closing_odds = $3 WHERE handle = $1 AND post_id = $2', [r.handle, r.post_id, c]);
    n++;
  }
  return n;
}

/** «Наші правила (без ШІ)»: the reader's right answers matched again with today's candidates — after a start and once a day. */
let rulesAt = 0;
export async function checkRules(): Promise<void> {
  if (Date.now() - rulesAt < 86_400_000) return;
  rulesAt = Date.now();
  const cands = await tgCandidates(new Date(Date.now() - 60 * 86_400_000).toISOString());
  await runRulesGolden(({ at, ai }) => {
    if (!ai.isTip) return { kind: 'other' };
    const p = parseTgPost(aiLine(ai), at, cands);
    return ai.market === 'map_total' || ai.market === 'map_handicap' ? roundsMarket(p, ai) : p;
  });
}

/** Once a day: the OCR text and the reader's raw answer of posts older than 60 days dropped (what was read stays: the tip, its result, its money). */
let tidiedAt = 0;
async function tidyOld(): Promise<void> {
  if (Date.now() - tidiedAt < 86_400_000) return;
  tidiedAt = Date.now();
  await pool.query(`UPDATE tg_posts SET ocr = NULL, ai_raw = NULL WHERE posted_at < now() - interval '60 days' AND (ocr IS NOT NULL OR ai_raw IS NOT NULL)`);
  await pool.query(`DELETE FROM tg_candidates WHERE dismissed AND last_at < now() - interval '90 days'`);
}

/** «Перечитати сумнівні»: every doubtful post not sorted by the admin read again (up to 30, one by one, in the background). */
export const doubtRun = { running: false, done: 0, total: 0 };
export async function rereadDoubtful(): Promise<void> {
  if (doubtRun.running) return;
  const { rows } = await pool.query<{ handle: string; post_id: number }>(`SELECT handle, COALESCE(part_of, post_id) AS post_id FROM tg_posts WHERE doubt IS NOT NULL AND fixed_by IS NULL ORDER BY posted_at DESC LIMIT 30`);
  const uniq = [...new Map(rows.map((r) => [`${r.handle}/${r.post_id}`, r])).values()];
  doubtRun.running = true; doubtRun.done = 0; doubtRun.total = uniq.length;
  try { for (const r of uniq) { await rereadPost(r.handle, r.post_id).catch(() => false); doubtRun.done++; } }
  finally { doubtRun.running = false; }
}

let timer: ReturnType<typeof setTimeout> | null = null;
export const tgNextAt = { at: 0 };
export function startTgSources(): void {
  const next = () => { const ms = isNight() ? TG_NIGHT_MS : TG_EVERY_MS; tgNextAt.at = Date.now() + ms; timer = setTimeout(run, ms); };
  const run = () => { void tgCycle().catch((e) => console.warn('[tg] cycle:', (e as Error).message)).finally(next); };
  if (!timer) { tgNextAt.at = Date.now() + 90_000; timer = setTimeout(run, 90_000); }
}

/** «Додати канал»: what the channel looks like before we start reading it. */
export async function previewChannel(link: string) {
  const handle = publicHandle(link);
  const inv = handle ? null : inviteHash(link);
  if (inv) {
    // a private channel: what the invite shows (posts are read after the account joins it)
    if (!accountEnabled()) return { ok: false as const, error: 'Це запрошення в приватний канал — щоб його читати, підключіть акаунт Telegram (ключі TG_API_ID, TG_API_HASH, TG_SESSION у Railway)' };
    try {
      const i = await inviteInfo(inv);
      const h = i.id ? privateHandle(i.id) : null;
      const exists = h ? (await pool.query('SELECT 1 FROM tg_channels WHERE handle = $1', [h])).rowCount! > 0 : false;
      return { ok: true as const, handle: h || `+${inv}`, title: i.title, subscribers: i.subscribers, posts: 0, tipLike: 0, recognized: 0, exists, private: true, joined: i.joined };
    } catch (e) { return { ok: false as const, error: `Telegram: ${(e as Error).message.slice(0, 160)}` }; }
  }
  if (!handle) return { ok: false as const, error: 'Не схоже на посилання t.me/… або @нікнейм' };
  let page;
  try { page = await fetchChannelPage(handle); } catch (e) { return { ok: false as const, error: (e as Error).message }; }
  if (!page.isPublic) return { ok: false as const, error: 'Канал не знайдено або він приватний' };
  const cands = await tgCandidates();
  // the preview reads captions only (a screenshot takes seconds) — screenshots are read once the channel is added
  const parsed: TgParsed[] = [];
  for (const p of page.posts) { if (p.text) parsed.push(parseTgPost(p.text, p.at, cands)); }
  const exists = (await pool.query('SELECT 1 FROM tg_channels WHERE handle = $1', [handle])).rowCount! > 0;
  return { ok: true as const, handle, title: page.title, subscribers: page.subscribers, posts: page.posts.length, tipLike: parsed.filter((p) => p.kind !== 'other').length, recognized: parsed.filter((p) => p.kind === 'bet').length, exists };
}
