/**
 * The predictor's long history (table match_archive), loaded in the background and kept fresh:
 *  - Dota 2: OpenDota's pro games for 2 years, grouped into series (every game is a «map»: who won it), league tier from OpenDota's leagues;
 *  - CS2: Liquipedia's S/A-tier tournaments of the last year and B-tier of the last 4 months — every match with its maps (name, rounds);
 *  - transfers: Liquipedia's Portal:Transfers for both games (roster changes, stand-ins);
 *  - the Dota patch list (a new patch makes old form less telling).
 * Gentle by design: OpenDota ~1 call a second in short runs, Liquipedia one tournament at a time through the shared limiter and 429 pause.
 */
import * as cheerio from 'cheerio';
import { pool } from '../db/client';
import { lpPageHtml, parseMaps } from './liquipediaFeed';
import { normalizeTeam } from '../utils/matchUtils';

export type Game = 'cs2' | 'dota2';
export interface ArchiveMap { map: string | null; s1: number | null; s2: number | null; w: 1 | 2; g?: number }
export interface ArchiveRow { extId: string; game: Game; startAt: Date; team1: string; team2: string; score1: number; score2: number; matchType: string | null; tier: string | null; tournament: string | null; maps: ArchiveMap[]; source: 'opendota' | 'liquipedia' }

const DAY = 86_400_000;
const OD = 'https://api.opendota.com/api';
const odKey = () => (process.env.OPENDOTA_API_KEY ? `api_key=${encodeURIComponent(process.env.OPENDOTA_API_KEY)}` : '');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── settings: the cursors of each loader (app_settings) ──
async function getState<T>(key: string, def: T): Promise<T> {
  const v = (await pool.query<{ value: string }>('SELECT value FROM app_settings WHERE key = $1', [key]).catch(() => ({ rows: [] as { value: string }[] }))).rows[0]?.value;
  try { return v ? { ...def, ...JSON.parse(v) } : def; } catch { return def; }
}
async function setState(key: string, v: unknown): Promise<void> {
  await pool.query(`INSERT INTO app_settings(key, value) VALUES($1, $2) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, JSON.stringify(v)]).catch(() => {});
}

/** Saves archive rows; a series seen again (more games on the next page) keeps every game once. */
export async function saveArchive(rows: ArchiveRow[]): Promise<number> {
  let n = 0;
  for (const r of rows) {
    let maps = r.maps;
    if (r.source === 'opendota') {
      const old = (await pool.query<{ maps: ArchiveMap[] | null }>('SELECT maps FROM match_archive WHERE ext_id = $1', [r.extId]).catch(() => ({ rows: [] as { maps: ArchiveMap[] | null }[] }))).rows[0]?.maps;
      if (old?.length) { const by = new Map<number | string, ArchiveMap>(); for (const m of [...old, ...maps]) by.set(m.g ?? `${m.map}:${m.s1}:${m.s2}`, m); maps = [...by.values()].sort((a, b) => (a.g ?? 0) - (b.g ?? 0)); }
    }
    const s1 = r.source === 'opendota' ? maps.filter((m) => m.w === 1).length : r.score1, s2 = r.source === 'opendota' ? maps.filter((m) => m.w === 2).length : r.score2;
    await pool.query(
      `INSERT INTO match_archive (ext_id, game, start_at, team1, team2, score1, score2, match_type, tier, tournament, maps, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (ext_id) DO UPDATE SET start_at = LEAST(match_archive.start_at, EXCLUDED.start_at), score1 = EXCLUDED.score1, score2 = EXCLUDED.score2,
         match_type = COALESCE(EXCLUDED.match_type, match_archive.match_type), tier = COALESCE(EXCLUDED.tier, match_archive.tier), tournament = COALESCE(EXCLUDED.tournament, match_archive.tournament),
         maps = EXCLUDED.maps, updated_at = now()`,
      [r.extId, r.game, r.startAt, r.team1, r.team2, s1, s2, r.matchType, r.tier, r.tournament?.slice(0, 300) ?? null, JSON.stringify(maps), r.source]).then(() => n++).catch(() => {});
  }
  return n;
}

// ── Dota 2 · OpenDota ──
export interface OdGame { match_id: number; start_time: number; radiant_team_id: number | null; radiant_name: string | null; dire_team_id: number | null; dire_name: string | null; leagueid?: number | null; league_name?: string | null; series_id?: number | null; series_type?: number | null; radiant_win: boolean | null }
const BO: Record<number, string> = { 0: 'BO1', 1: 'BO3', 2: 'BO5', 3: 'BO2' };

/** OpenDota pro games → series rows: team1 is the team with the lower id (the same side whichever page a game comes from), every game a map. */
export function odSeries(games: OdGame[], tierOf: (leagueId: number | null | undefined) => string | null = () => null): ArchiveRow[] {
  const by = new Map<string, ArchiveRow & { ids: [number, number] }>();
  for (const g of games) {
    if (!g.radiant_team_id || !g.dire_team_id || !g.radiant_name || !g.dire_name || g.radiant_win == null || !g.start_time) continue;
    const ids: [number, number] = g.radiant_team_id < g.dire_team_id ? [g.radiant_team_id, g.dire_team_id] : [g.dire_team_id, g.radiant_team_id];
    const names = g.radiant_team_id < g.dire_team_id ? [g.radiant_name, g.dire_name] : [g.dire_name, g.radiant_name];
    const key = g.series_id && g.series_id > 0 ? `od:${g.series_id}:${ids[0]}:${ids[1]}` : `od:m${g.match_id}`;
    const winnerId = g.radiant_win ? g.radiant_team_id : g.dire_team_id;
    const at = new Date(g.start_time * 1000);
    const row = by.get(key) || { extId: key, game: 'dota2' as const, startAt: at, team1: names[0], team2: names[1], score1: 0, score2: 0, matchType: g.series_type != null ? BO[g.series_type] ?? null : null, tier: tierOf(g.leagueid), tournament: g.league_name || null, maps: [], source: 'opendota' as const, ids };
    if (at < row.startAt) row.startAt = at;
    row.maps.push({ map: null, s1: null, s2: null, w: winnerId === ids[0] ? 1 : 2, g: g.match_id });
    by.set(key, row);
  }
  return [...by.values()].map(({ ids: _ids, ...r }) => {
    r.maps.sort((a, b) => (a.g ?? 0) - (b.g ?? 0));
    return { ...r, score1: r.maps.filter((m) => m.w === 1).length, score2: r.maps.filter((m) => m.w === 2).length };
  });
}

let leagueTier: { at: number; map: Map<number, string> } = { at: 0, map: new Map() };
/** OpenDota league tiers: premium → S, professional → B, amateur → D (once a day). */
async function odTiers(): Promise<(id: number | null | undefined) => string | null> {
  if (Date.now() - leagueTier.at > DAY) {
    try {
      const res = await fetch(`${OD}/leagues${odKey() ? `?${odKey()}` : ''}`, { signal: AbortSignal.timeout(30_000) });
      if (res.ok) {
        const list = (await res.json()) as { leagueid: number; tier: string | null }[];
        const T: Record<string, string> = { premium: 'S', professional: 'B', amateur: 'D' };
        leagueTier = { at: Date.now(), map: new Map(list.filter((l) => l.tier && T[l.tier]).map((l) => [l.leagueid, T[l.tier!]])) };
      }
    } catch { /* tiers stay unknown */ }
  }
  return (id) => (id ? leagueTier.map.get(id) ?? null : null);
}

async function odPage(lessThan?: number): Promise<OdGame[] | null> {
  const q = [lessThan ? `less_than_match_id=${lessThan}` : '', odKey()].filter(Boolean).join('&');
  try {
    const res = await fetch(`${OD}/proMatches${q ? `?${q}` : ''}`, { signal: AbortSignal.timeout(30_000), headers: { Accept: 'application/json' } });
    if (!res.ok) { archiveState.dotaError = `OpenDota HTTP ${res.status}`; return null; }
    return (await res.json()) as OdGame[];
  } catch (e) { archiveState.dotaError = `OpenDota: ${(e as Error).message}`; return null; }
}

interface OdCursor { older: number | null; newest: number | null; done: boolean; oldestAt: number | null; pages: number; forwardAt: number }
const OD_YEARS = 2;
/** One short run: up to `pages` pages back in time (until 2 years ago), then, once done, the new games since the newest one (every 6 h). */
export async function runOpenDota(pages = 25): Promise<number> {
  const c = await getState<OdCursor>('archive_od', { older: null, newest: null, done: false, oldestAt: null, pages: 0, forwardAt: 0 });
  const tierOf = await odTiers();
  let saved = 0;
  const until = Date.now() / 1000 - OD_YEARS * 365 * 86_400;
  if (!c.done) {
    for (let i = 0; i < pages; i++) {
      const list = await odPage(c.older ?? undefined);
      if (!list) break;
      if (!list.length) { c.done = true; break; }
      archiveState.dotaError = null;
      saved += await saveArchive(odSeries(list, tierOf));
      const minId = Math.min(...list.map((g) => g.match_id)), maxId = Math.max(...list.map((g) => g.match_id));
      c.older = minId; c.newest = Math.max(c.newest ?? 0, maxId); c.pages++;
      c.oldestAt = Math.min(...list.map((g) => g.start_time)) * 1000;
      if (Math.min(...list.map((g) => g.start_time)) < until) { c.done = true; break; }
      await sleep(1_100);
    }
  } else if (Date.now() - c.forwardAt > 6 * 3_600_000) {
    // forward: the newest pages until the newest game already saved
    let before: number | undefined, top = c.newest ?? 0;
    for (let i = 0; i < 10; i++) {
      const list = await odPage(before);
      if (!list?.length) break;
      saved += await saveArchive(odSeries(list, tierOf));
      top = Math.max(top, ...list.map((g) => g.match_id));
      before = Math.min(...list.map((g) => g.match_id));
      if (before <= (c.newest ?? 0)) break;
      await sleep(1_100);
    }
    c.newest = top; c.forwardAt = Date.now();
  }
  await setState('archive_od', c);
  return saved;
}

// ── CS2 · Liquipedia tournaments ──
export interface LpTournament { page: string; name: string; end: number; tier: 'S' | 'A' | 'B' }
const MON: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
/** The end date of a Liquipedia date cell: «Nov 18 - 30, 2026», «Dec 28, 2025 - Jan 4, 2026», «2026-11-18», «Nov 30, 2026». */
export function endDateOf(text: string): number | null {
  const t = text.replace(/\s+/g, ' ').trim();
  const iso = [...t.matchAll(/(\d{4})-(\d{2})-(\d{2})/g)].pop();
  if (iso) return Date.UTC(+iso[1], +iso[2] - 1, +iso[3]);
  const year = [...t.matchAll(/\b(20\d{2})\b/g)].pop()?.[1];
  if (!year) return null;
  const parts = [...t.matchAll(/\b([A-Z][a-z]{2})[a-z]*\.? (\d{1,2})\b|(?:-|–)\s*(\d{1,2})\b/g)];
  let mon: number | null = null, day: number | null = null;
  for (const p of parts) {
    if (p[1] && MON[p[1].toLowerCase()] != null) { mon = MON[p[1].toLowerCase()]; day = +p[2]; } else if (p[3] && mon != null) day = +p[3];
  }
  return mon != null && day != null ? Date.UTC(+year, mon, day) : null;
}

/** A tier page («S-Tier_Tournaments»): every tournament with its page and end date. */
export function parseTierPage(html: string, tier: 'S' | 'A' | 'B', wiki = 'counterstrike'): LpTournament[] {
  const $ = cheerio.load(html);
  const out: LpTournament[] = [];
  const seen = new Set<string>();
  const take = (row: cheerio.Cheerio<any>, link: cheerio.Cheerio<any>) => {
    const href = (link.attr('href') || '').replace(/^https?:\/\/liquipedia\.net/, '');
    const m = new RegExp(`^/${wiki}/([^?#]+)$`).exec(href);
    if (!m || /:/.test(m[1])) return;
    const page = decodeURIComponent(m[1]);
    const dateText = row.find('[class*="Date"]').first().text() || row.text();
    const end = endDateOf(dateText);
    if (!end || seen.has(page)) return;
    seen.add(page);
    out.push({ page, name: (link.attr('title') || link.text()).trim(), end, tier });
  };
  $('.gridRow').each((_, el) => { const row = $(el); const link = row.find('.gridCell.Tournament a[href], [class*="Tournament"] a[href]').filter((_, a) => !!$(a).text().trim()).first(); if (link.length) take(row, link); });
  if (!out.length) $('table tr').each((_, el) => { const row = $(el); const link = row.find('td a[href]').filter((_, a) => !!$(a).text().trim() && !/team|player/i.test($(a).attr('href') || '')).first(); if (link.length) take(row, link); });
  return out;
}

const normMap = (m: string) => (/^dust\s?(ii|2)$/i.test(m) ? 'Dust2' : m);
/** A tournament page's matches with their maps and start time (the popup's timer), team1 first as on the page. */
export function parseTournamentArchive(html: string): { team1: string; team2: string; at: number | null; maps: ArchiveMap[] }[] {
  const $ = cheerio.load(html);
  const out: { team1: string; team2: string; at: number | null; maps: ArchiveMap[] }[] = [];
  $('.brkts-match, .brkts-matchlist-match').each((_, el) => {
    const opps = $(el).find('.brkts-opponent-entry, .brkts-matchlist-opponent');
    if (opps.length < 2) return;
    const name = (i: number) => { const o = opps.eq(i); return (o.attr('aria-label') || o.find('[data-highlightingclass]').first().attr('data-highlightingclass') || o.attr('data-highlightingclass')
      || o.find('a[title]').first().attr('title') || o.find('.name, .team-template-text').first().text() || '').replace(/\s*\(page does not exist\)\s*$/, '').trim(); };
    const popup = $(el).find('.brkts-popup').first();
    const scope = popup.length ? popup : $(el);
    const ts = Number(scope.find('.timer-object[data-timestamp]').first().attr('data-timestamp') || $(el).find('.timer-object[data-timestamp]').first().attr('data-timestamp'));
    const maps = parseMaps(scope.html() || '')
      .filter((m) => m.score1 != null && m.score2 != null && m.score1 !== m.score2)
      .map((m) => ({ map: normMap(m.map), s1: m.score1, s2: m.score2, w: (m.score1! > m.score2! ? 1 : 2) as 1 | 2 }));
    if (name(0) && name(1) && maps.length) out.push({ team1: name(0), team2: name(1), at: ts > 0 ? ts * 1000 : null, maps });
  });
  return out;
}

interface LpCursor { list: LpTournament[]; listAt: number; done: string[] }
const LP_TIERS: [('S' | 'A' | 'B'), number][] = [['S', 365], ['A', 365], ['B', 120]];
/** One tournament (its page and stage pages, ≤ 5 calls): its matches with maps into the archive. */
export async function runLiquipediaCs(): Promise<number> {
  const c = await getState<LpCursor>('archive_lp', { list: [], listAt: 0, done: [] });
  if (Date.now() - c.listAt > 7 * DAY || !c.list.length) {
    const list: LpTournament[] = [];
    for (const [t, days] of LP_TIERS) {
      const html = await lpPageHtml('cs2', `${t}-Tier_Tournaments`);
      if (!html) { archiveState.csError = 'Liquipedia: сторінку турнірів не отримано (пауза або ліміт) — повтор пізніше'; return 0; }
      list.push(...parseTierPage(html, t).filter((x) => x.end < Date.now() && x.end > Date.now() - days * DAY));
    }
    c.list = list.sort((a, b) => b.end - a.end); c.listAt = Date.now();
    await setState('archive_lp', c);
  }
  const next = c.list.find((x) => !c.done.includes(x.page));
  if (!next) return 0;
  const pages = [next.page];
  const first = await lpPageHtml('cs2', next.page);
  if (!first) { archiveState.csError = 'Liquipedia: пауза або ліміт — повтор пізніше'; return 0; }
  archiveState.csError = null;
  const htmls = [first];
  const subs = [...new Set([...first.matchAll(/href="\/counterstrike\/([^"#?]+)"/gi)].map((m) => decodeURIComponent(m[1])).filter((x) => x.startsWith(`${next.page}/`) && !/\/(Statistics|Prize|Media|Participants|Qualifier)/i.test(x)))].slice(0, 4);
  for (const sp of subs) { const h = await lpPageHtml('cs2', sp); if (h) htmls.push(h); pages.push(sp); }
  const rows: ArchiveRow[] = [];
  htmls.forEach((h, pi) => parseTournamentArchive(h).forEach((m, i) => {
    const w1 = m.maps.filter((x) => x.w === 1).length, w2 = m.maps.filter((x) => x.w === 2).length, need = Math.max(w1, w2);
    rows.push({ extId: `lp:${pages[pi]}:${normalizeTeam(m.team1)}:${normalizeTeam(m.team2)}:${m.at ?? i}`.slice(0, 200), game: 'cs2', startAt: new Date(m.at ?? next.end - (htmls.length - pi) * 3_600_000 - (100 - i) * 60_000),
      team1: m.team1, team2: m.team2, score1: w1, score2: w2, matchType: need >= 3 ? 'BO5' : need === 2 ? 'BO3' : 'BO1', tier: next.tier, tournament: next.name, maps: m.maps, source: 'liquipedia' });
  }));
  const n = await saveArchive(rows);
  c.done.push(next.page);
  await setState('archive_lp', c);
  return n;
}

// ── transfers · Liquipedia Portal:Transfers ──
export interface Transfer { date: string; player: string; from: string | null; to: string | null; role: string | null }
/** Portal:Transfers rows: date, player(s), the team left and the team joined, a role (stand-in, inactive) when shown. */
export function parseTransfers(html: string): Transfer[] {
  const $ = cheerio.load(html);
  const out: Transfer[] = [];
  const team = (c: cheerio.Cheerio<any>) => (c.find('[data-highlightingclass]').first().attr('data-highlightingclass') || c.find('a[title]').first().attr('title') || c.find('.team-template-text').first().text() || '').replace(/\s*\(page does not exist\)\s*$/, '').trim() || null;
  $('.divRow').each((_, el) => {
    const row = $(el);
    const date = /(\d{4}-\d{2}-\d{2})/.exec(row.find('[class*="Date"]').first().text())?.[1];
    if (!date) return;
    const player = row.find('[class*="Name"]').first().text().replace(/\s+/g, ' ').trim();
    const from = team(row.find('[class*="OldTeam"]').first()), to = team(row.find('[class*="NewTeam"]').first());
    const role = /stand-?in|substitute|inactive|loan|coach/i.exec(row.text())?.[0]?.toLowerCase() ?? null;
    if (from || to) out.push({ date, player, from, to, role });
  });
  return out;
}
export async function runTransfers(game: Game): Promise<number> {
  const html = await lpPageHtml(game, 'Portal:Transfers');
  if (!html) return 0;
  let n = 0;
  for (const t of parseTransfers(html)) {
    await pool.query(`INSERT INTO team_transfers (key, game, date, player, from_team, to_team, role) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (key) DO NOTHING`,
      [`${game}|${t.date}|${t.player}|${t.from}|${t.to}`.slice(0, 400), game, t.date, t.player.slice(0, 200), t.from, t.to, t.role]).then((r) => { n += r.rowCount || 0; }).catch(() => {});
  }
  return n;
}

// ── the Dota patch ──
let patch: { at: number; name: string | null; date: number | null } = { at: 0, name: null, date: null };
/** The latest Dota patch and its date (OpenDota's constants, once a day). */
export async function dotaPatch(): Promise<{ name: string | null; date: number | null }> {
  if (Date.now() - patch.at > DAY) {
    try {
      const res = await fetch(`${OD}/constants/patch`, { signal: AbortSignal.timeout(20_000) });
      if (res.ok) {
        const list = (await res.json()) as { name: string; date: string }[];
        const last = [...list].sort((a, b) => Date.parse(a.date) - Date.parse(b.date)).pop();
        patch = { at: Date.now(), name: last?.name ?? null, date: last ? Date.parse(last.date) : null };
      }
    } catch { patch.at = Date.now() - DAY + 3_600_000; /* retry in an hour */ }
  }
  return { name: patch.name, date: patch.date };
}

// ── the schedule: called from the feed refresh; each part keeps its own pace ──
export const archiveState: { running: boolean; lastAt: number; dotaError: string | null; csError: string | null } = { running: false, lastAt: 0, dotaError: null, csError: null };
const last = { od: 0, lp: 0, tr: 0 };
export async function refreshArchive(force = false): Promise<void> {
  if (archiveState.running || process.env.ARCHIVE_DISABLED) return;
  archiveState.running = true;
  try {
    const now = Date.now();
    if (force || now - last.od > 10 * 60_000) { last.od = now; await runOpenDota().catch((e) => { archiveState.dotaError = (e as Error).message; }); }
    if (force || now - last.lp > 4 * 60_000) { last.lp = now; await runLiquipediaCs().catch((e) => { archiveState.csError = (e as Error).message; }); }
    if (force || now - last.tr > 12 * 3_600_000) { last.tr = now; for (const g of ['cs2', 'dota2'] as const) await runTransfers(g).catch(() => 0); }
    void dotaPatch();
    archiveState.lastAt = Date.now();
  } finally { archiveState.running = false; }
}

/** What the admin sees in «Звідки дані»: rows per game, the oldest date, the loaders' progress. */
export async function archiveStatus() {
  const rows = (await pool.query<{ game: string; n: string; oldest: Date | null; with_maps: string }>(
    `SELECT game, count(*) AS n, min(start_at) AS oldest, count(*) FILTER (WHERE maps->0->>'map' IS NOT NULL) AS with_maps
       FROM match_archive GROUP BY game`).catch(() => ({ rows: [] as never[] }))).rows;
  const od = await getState<OdCursor>('archive_od', { older: null, newest: null, done: false, oldestAt: null, pages: 0, forwardAt: 0 });
  const lp = await getState<LpCursor>('archive_lp', { list: [], listAt: 0, done: [] });
  const tr = (await pool.query<{ n: string }>(`SELECT count(*) AS n FROM team_transfers WHERE date > CURRENT_DATE - 30`).catch(() => ({ rows: [{ n: '0' }] }))).rows[0];
  const g = (x: string) => rows.find((r) => r.game === x);
  return {
    dota2: { matches: Number(g('dota2')?.n || 0), oldest: g('dota2')?.oldest ?? null, done: od.done, error: archiveState.dotaError },
    cs2: { matches: Number(g('cs2')?.n || 0), oldest: g('cs2')?.oldest ?? null, withMaps: Number(g('cs2')?.with_maps || 0), tournaments: lp.done.length, total: lp.list.length, error: archiveState.csError },
    transfers30d: Number(tr?.n || 0),
    patch: patch.name ? { name: patch.name, date: patch.date } : null,
    running: archiveState.running, lastAt: archiveState.lastAt || null,
  };
}
