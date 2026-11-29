// ═══════════════════════════════════════════════════════════════
// Azuro (api.onchainfeed.org) — the Match Winner odds of an on-chain bookmaker protocol (~30 betting sites run on it).
//   • public, no key: the pre-match esports games, then their markets; asked every 15 minutes
//   • only «Match Winner» of the whole match (the market name comes from Azuro's own dictionaries by the outcome id)
//   • the odds sit next to the bookmakers' (azCoeff1/2), they replace none; the last ones before the start are kept
// Off with AZURO_OFF=1.
// ═══════════════════════════════════════════════════════════════

import { getMarketName, getSelectionName } from '@azuro-org/dictionaries';
import type { TipsGgMatch } from './matchTypes';
import { pool } from '../db/client';
import { pauseInfo, recordFailure, recordSuccess } from './circuitBreaker';
import { isTbd } from '../utils/matchUtils';

export const AZURO_PARSER = 'azuro';
const API = 'https://api.onchainfeed.org/api/v1/public/market-manager';
const ENV = process.env.AZURO_ENV || 'PolygonUSDT';
const EVERY_MS = 15 * 60_000;
const H = 3_600_000;
export const azuroEnabled = () => process.env.AZURO_OFF !== '1';

type Game = 'cs2' | 'dota2';
export interface AzMatch { id: string; game: Game; team1: string; team2: string; start: string; league: string; c1: number | null; c2: number | null; close1: number | null; close2: number | null; closed: boolean }
interface CacheShape { at: number; failedAt: number; matches: AzMatch[]; sports: string[] }
const empty = (): CacheShape => ({ at: 0, failedAt: 0, matches: [], sports: [] });
let cache: CacheShape = empty();
let hydrated = false;
const DB_KEY = 'feed_azuro_cache';

async function hydrate(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  try {
    const { rows } = await pool.query<{ value: string }>('SELECT value FROM app_settings WHERE key = $1', [DB_KEY]);
    if (rows[0]?.value) cache = { ...empty(), ...JSON.parse(rows[0].value) };
  } catch (e) { console.warn('[azuro] cache ← db failed:', (e as Error).message); }
}
function save(): void {
  pool.query(`INSERT INTO app_settings(key, value) VALUES($1, $2) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [DB_KEY, JSON.stringify(cache)])
    .catch((e) => console.warn('[azuro] cache → db failed:', (e as Error).message));
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path.startsWith('http') ? path : `${API}${path}`, {
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(20_000),
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    // what Azuro said, so the log shows the cause (a renamed filter, a moved path), not a bare code
    const said = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 90);
    throw Object.assign(new Error(`HTTP ${res.status} · ${path.split('?')[0]}${said ? ` · ${said}` : ''}`), { status: res.status });
  }
  return (await res.json()) as T;
}

const ORIGIN = 'https://api.onchainfeed.org', PUBLIC = `${ORIGIN}/api/v1/public`;
/** Where Azuro's feed lives now: the paths read from its own API description (it moved /games-by-filters once) — found once, kept. */
let paths: { games: string; conds: string } = { games: '/games-by-filters', conds: '/conditions-by-game-ids' };
export let azDiscovery = '';
/** From an OpenAPI description's paths: the games list (by filters) and the conditions of game ids. */
export function pickFeedPaths(all: string[]): { games: string | null; conds: string | null } {
  const ok = all.filter((x) => !/\{/.test(x));
  const games = ok.find((x) => /games?[-_/]?by[-_/]?filters?/i.test(x)) || ok.find((x) => /market-manager\/.*games$/i.test(x)) || ok.find((x) => /feed\/.*games$|\/games$/i.test(x) && !/bet|bonus|search|ids/i.test(x)) || null;
  const conds = ok.find((x) => /conditions?[-_/]?by[-_/]?game[-_/]?ids?/i.test(x)) || ok.find((x) => /conditions/i.test(x) && /game/i.test(x) && !/state|bet/i.test(x)) || null;
  return { games, conds };
}
const absolute = (x: string) => (x.startsWith('/api/') ? `${ORIGIN}${x}` : `${PUBLIC}${x}`);
async function discoverPaths(): Promise<boolean> {
  const tried: string[] = [];
  for (const u of ['/gateway/docs-json', '/gateway/docs/json', '/gateway/docs/swagger.json', '/gateway/docs/openapi.json', '/gateway/swagger.json', '/gateway/openapi.json', '/gateway/docs/swagger-ui-init.js']) {
    tried.push(u);
    try {
      const res = await fetch(`${PUBLIC}${u}`, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) continue;
      const txt = await res.text();
      const m = /"paths"\s*:/.test(txt) ? txt : '';
      if (!m) continue;
      const all = [...new Set([...txt.matchAll(/"(\/[A-Za-z0-9/_{}.-]+)"\s*:\s*\{\s*"(?:get|post)"/g)].map((x) => x[1]))];
      const p = pickFeedPaths(all);
      azDiscovery = `опис API ${u}: ${all.filter((x) => /game|condition/i.test(x)).slice(0, 8).join(', ') || 'без шляхів games'}`;
      if (p.games && p.conds) { paths = { games: absolute(p.games), conds: absolute(p.conds) }; return true; }
    } catch { /* next */ }
  }
  if (!azDiscovery) azDiscovery = `опис API не знайдено (${tried.length} адрес)`;
  return false;
}

/** Which game an Azuro sport is: «CS2», «Counter-Strike» → CS2; «Dota 2» → Dota 2; anything else → null. */
export function azGame(sport: { slug?: string; name?: string } | undefined): Game | null {
  const s = `${sport?.slug || ''} ${sport?.name || ''}`.toLowerCase();
  if (/counter|\bcs\s?2\b|\bcs-?go\b|\bcs\b/.test(s)) return 'cs2';
  if (/dota/.test(s)) return 'dota2';
  return null;
}

interface AzGame { gameId: string; title?: string; startsAt: string | number; state?: string; sport?: { slug?: string; name?: string }; league?: { name?: string }; participants?: { name: string }[];
  sportSlug?: string; sportName?: string; leagueName?: string } // the newer flat shape
const sportOf = (g: AzGame) => g.sport || { slug: g.sportSlug, name: g.sportName };
interface AzCondition { conditionId: string; state?: string; game?: { gameId: string }; outcomes?: { outcomeId: string; odds: string; state?: string; hidden?: boolean }[] }

/** A game's «Match Winner» (whole match) odds, as [team 1, team 2]. */
export function matchWinnerOdds(conds: AzCondition[]): [number, number] | null {
  for (const c of conds) {
    if (c.state && c.state !== 'Active') continue;
    const outs = (c.outcomes || []).filter((o) => !o.hidden);
    if (outs.length !== 2) continue;
    let name = '';
    try { name = getMarketName({ outcomeId: outs[0].outcomeId }); } catch { continue; }
    if (name !== 'Match Winner') continue;
    const by: Record<string, number> = {};
    for (const o of outs) {
      let sel = '';
      try { sel = getSelectionName({ outcomeId: o.outcomeId }); } catch { /* unknown outcome */ }
      const v = Number(o.odds);
      if ((sel === '1' || sel === '2') && Number.isFinite(v) && v > 1.01 && v < 50) by[sel] = Math.round(v * 100) / 100;
    }
    if (by['1'] && by['2']) return [by['1'], by['2']];
  }
  return null;
}

export function mergeAz(old: AzMatch[], fresh: AzMatch[], now = Date.now()): AzMatch[] {
  const prev = new Map(old.map((m) => [m.id, m]));
  const out = new Map<string, AzMatch>();
  for (const m of fresh) {
    const o = prev.get(m.id), before = Date.parse(m.start) > now;
    out.set(m.id, { ...m, close1: before && m.c1 != null ? m.c1 : o?.close1 ?? null, close2: before && m.c2 != null ? m.c2 : o?.close2 ?? null });
  }
  for (const o of old) if (!out.has(o.id) && Date.parse(o.start) > now - 2 * 24 * H) out.set(o.id, { ...o, closed: true });
  return [...out.values()];
}

let busy = false;
/** Called from the 2-minute refresh; asks Azuro every 15 minutes. */
export async function refreshAzuro(force = false): Promise<void> {
  if (!azuroEnabled() || busy || pauseInfo(AZURO_PARSER)) return;
  busy = true;
  try {
    await hydrate();
    const now = Date.now();
    if (!force && (now - cache.at < EVERY_MS || now - cache.failedAt < 30 * 60_000)) return;
    // the filters Azuro takes have changed before: the usual ones first, then looser ones (games filtered by sport here) — a 404 moves on
    const variants: Record<string, string>[] = [
      { environment: ENV, gameState: 'Prematch', sportHub: 'esports', orderBy: 'startsAt', orderDirection: 'asc' },
      { environment: ENV, gameState: 'Prematch', orderBy: 'startsAt', orderDirection: 'asc' },
      { environment: ENV, gameState: 'Prematch' },
      { environment: ENV },
    ];
    let games: AzGame[] = [], lastErr: unknown = null, used = -1, moved = false;
    for (let v = 0; v < variants.length && used < 0; v++) {
      // the path itself is gone (every filter set 404s on the first): where it went is read from Azuro's API description, once
      if (v === 1 && !moved && (lastErr as { status?: number })?.status === 404 && /<html/i.test((lastErr as Error).message)) {
        moved = true;
        if (await discoverPaths()) { v = -1; continue; }
      }
      try {
        const got: AzGame[] = [];
        for (let page = 1; page <= (v ? 10 : 5); page++) {
          const r = await call<{ games?: AzGame[]; totalPages?: number }>(`${paths.games}?${new URLSearchParams({ ...variants[v], perPage: '100', page: String(page) })}`);
          got.push(...(r.games || []));
          if (!r.totalPages || page >= r.totalPages) break;
        }
        games = got.filter((g) => !g.state || /prematch|created|active/i.test(g.state)); used = v;
      } catch (e) { lastErr = e; if ((e as { status?: number }).status !== 404 && (e as { status?: number }).status !== 400) throw e; }
    }
    if (used < 0) throw Object.assign(new Error(`${(lastErr as Error)?.message || 'немає відповіді'}${azDiscovery ? ` · ${azDiscovery}` : ''}`), { status: (lastErr as { status?: number })?.status });
    const ours = games.filter((g) => azGame(sportOf(g)) && (g.participants?.length ?? 0) === 2 && Number(g.startsAt) * 1000 < now + 4 * 24 * H);
    cache.sports = [...new Set(games.map((g) => sportOf(g).name || sportOf(g).slug || '?'))];
    const conds: AzCondition[] = [];
    for (let i = 0; i < ours.length; i += 40) {
      const r = await call<{ conditions?: AzCondition[] }>(paths.conds, { gameIds: ours.slice(i, i + 40).map((g) => g.gameId), environment: ENV, extended: false });
      conds.push(...(r.conditions || []));
    }
    const byGame = new Map<string, AzCondition[]>();
    for (const c of conds) { const id = c.game?.gameId; if (id) byGame.set(id, [...(byGame.get(id) || []), c]); }
    const fresh: AzMatch[] = [];
    for (const g of ours) {
      const [t1, t2] = g.participants!.map((p) => p.name);
      if (!t1 || !t2 || isTbd(t1) || isTbd(t2)) continue;
      const odds = matchWinnerOdds(byGame.get(g.gameId) || []);
      fresh.push({ id: g.gameId, game: azGame(sportOf(g))!, team1: t1, team2: t2, start: new Date(Number(g.startsAt) * 1000).toISOString(), league: g.league?.name || g.leagueName || '',
        c1: odds?.[0] ?? null, c2: odds?.[1] ?? null, close1: null, close2: null, closed: false });
    }
    cache.matches = mergeAz(cache.matches, fresh, now);
    cache.at = now;
    recordSuccess(AZURO_PARSER, `коефіцієнти CS2 і Dota 2 · ${fresh.length} матчів, з «Переможцем» ${fresh.filter((m) => m.c1 != null).length}${used ? ' · без фільтра esports (Azuro змінив фільтри)' : ''}`);
  } catch (e) {
    cache.failedAt = Date.now();
    const why = (e as Error).name === 'TimeoutError' ? 'не відповів за 20 с' : (e as Error).message;
    console.warn(`[azuro] ${why}`);
    recordFailure(AZURO_PARSER, why.slice(0, 160));
  } finally {
    save();
    busy = false;
  }
}

export function azuroMatches(game: Game): AzMatch[] {
  return azuroEnabled() ? cache.matches.filter((m) => m.game === game) : [];
}

const matchedN: Record<Game, number> = { cs2: 0, dota2: 0 };
/** Azuro's odds onto our matches (the same teams within 6 h of each other); returns how many got them. */
export function addAzuro(base: TipsGgMatch[], az: AzMatch[], same: (a: string, b: string) => boolean, game: Game): number {
  let n = 0;
  for (const m of base) {
    let swapped = false;
    const p = az.find((x) => {
      if (Math.abs(Date.parse(x.start) - Date.parse(m.startDate)) >= 6 * H) return false;
      if (same(m.nameTeam1, x.team1) && same(m.nameTeam2, x.team2)) { swapped = false; return true; }
      if (same(m.nameTeam1, x.team2) && same(m.nameTeam2, x.team1)) { swapped = true; return true; }
      return false;
    });
    if (!p) continue;
    const pair = (a: number | null, b: number | null) => (swapped ? [b, a] : [a, b]);
    if (p.c1 != null && p.c2 != null && !p.closed) [m.azCoeff1, m.azCoeff2] = pair(p.c1, p.c2);
    if (p.close1 != null && p.close2 != null) [m.azClose1, m.azClose2] = pair(p.close1, p.close2);
    if (m.azCoeff1 != null || m.azClose1 != null) n++;
  }
  matchedN[game] = n;
  return n;
}

/** For the admin card: what Azuro has now and how many of our matches got its odds. */
export async function azuroDiag(): Promise<{ at: string; nextAt: string; cs2: number; dota2: number; priced: number; matched: number; sports: string[] }> {
  await hydrate();
  const iso = (t: number) => (t ? new Date(t).toISOString() : '');
  const open = cache.matches.filter((m) => !m.closed);
  return { at: iso(cache.at), nextAt: iso(cache.at ? cache.at + EVERY_MS : 0), cs2: open.filter((m) => m.game === 'cs2').length, dota2: open.filter((m) => m.game === 'dota2').length,
    priced: open.filter((m) => m.c1 != null).length, matched: matchedN.cs2 + matchedN.dota2, sports: cache.sports.slice(0, 12) };
}

export function __setAzCache(c: Partial<CacheShape>): void { cache = { ...empty(), ...c }; hydrated = true; }
