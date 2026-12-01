// The predictor's markets: from our chance for the whole match, the chance to win one map, and from it every bet on the match —
// the win, 2:0 (handicap −1.5), handicap +1.5, the total of maps, map 1 — each against its price, the best one chosen;
// how sure we are (a range and a trust of 1–5), how much to stake (a part of Kelly), and the risk limits the admin sets.

export interface MarketPrice { c: number; src: string }
export interface Market {
  key: string;            // 'win', 'm2-0', 'h+1.5', 'over2.5', 'under2.5', 'map1'
  label: string;          // «Перемога NAVI», «NAVI 2:0», «Фора G2 +1.5», «Тотал карт більше 2.5», «NAVI на карті 1»
  sub: string;            // «матч», «фора NAVI −1.5», «G2 бере хоч одну карту»…
  pick: 1 | 2 | null;     // the team the bet is on (null — a total)
  p: number;              // our chance
  c: number | null;       // the price (decimal odds)
  src: string | null;     // where the price is from
  edge: number | null;    // p × c − 1
}

const clamp01 = (x: number) => Math.min(0.999, Math.max(0.001, x));
/** Maps to win the series: BO1 1, BO2 — (a draw is possible; treated per map), BO3 2, BO5 3. */
export const bestOf = (type: string | null | undefined): number => { const n = Number(String(type || '').replace(/\D/g, '')); return n >= 1 && n <= 7 ? n : 3; };

/** The chance to win a BO-n series when each map is won with q (independent maps). */
export function seriesChance(q: number, n: number): number {
  if (n <= 1) return q;
  if (n === 2) return q * q; // BO2: «the series» — both maps
  const need = Math.ceil(n / 2);
  // win `need` maps before losing `need`: Σ C(need−1+k, k) q^need (1−q)^k, k < need
  let p = 0, c = 1;
  for (let k = 0; k < need; k++) { if (k > 0) c = (c * (need - 1 + k)) / k; p += c * q ** need * (1 - q) ** k; }
  return p;
}

/** The series chance while it is played: team 1 still needs `need1` maps, team 2 `need2`, each map won with q. */
export function liveChance(q: number, need1: number, need2: number): number {
  if (need1 <= 0) return 1;
  if (need2 <= 0) return 0;
  // team 1 takes need1 maps before team 2 takes need2: Σ C(need1−1+k, k) q^need1 (1−q)^k, k < need2
  let p = 0, c = 1;
  for (let k = 0; k < need2; k++) { if (k > 0) c = (c * (need1 - 1 + k)) / k; p += c * q ** need1 * (1 - q) ** k; }
  return p;
}

/** The map chance that gives the series chance p (bisection). */
export function mapChance(p: number, n: number): number {
  if (n <= 2) return clamp01(p); // BO1; BO2 can end 1:1, its «win» is not a series — the map chance is taken as the match's
  let lo = 0.001, hi = 0.999;
  for (let i = 0; i < 50; i++) { const mid = (lo + hi) / 2; if (seriesChance(mid, n) < p) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}

export interface Prices { win1?: MarketPrice | null; win2?: MarketPrice | null; [key: string]: MarketPrice | null | undefined }

/** Every bet on the match with our chance and its price (if any). For BO3: win, 2:0, +1.5, the total of maps, map 1. */
export function marketsOf(p1: number, type: string | null | undefined, t1: string, t2: string, prices: Prices, map1?: { map: string; p: number } | null): Market[] {
  const n = bestOf(type), q = mapChance(p1, n);
  const out: Market[] = [];
  const add = (key: string, label: string, sub: string, pick: 1 | 2 | null, p: number) => {
    const pr = prices[key] ?? null;
    out.push({ key, label, sub, pick, p: Math.round(p * 1000) / 1000, c: pr?.c ?? null, src: pr?.src ?? null, edge: pr?.c ? Math.round((p * pr.c - 1) * 1000) / 1000 : null });
  };
  add('win1', `Перемога ${t1}`, 'матч', 1, p1);
  add('win2', `Перемога ${t2}`, 'матч', 2, 1 - p1);
  if (n === 3) {
    add('m2-0:1', `${t1} 2:0`, `фора ${t1} −1.5`, 1, q * q);
    add('m2-0:2', `${t2} 2:0`, `фора ${t2} −1.5`, 2, (1 - q) * (1 - q));
    add('h+1.5:1', `Фора ${t1} +1.5`, `${t1} бере хоч одну карту`, 1, 1 - (1 - q) * (1 - q));
    add('h+1.5:2', `Фора ${t2} +1.5`, `${t2} бере хоч одну карту`, 2, 1 - q * q);
    add('over2.5', 'Тотал карт більше 2.5', 'буде третя карта', null, 2 * q * (1 - q));
    add('under2.5', 'Тотал карт менше 2.5', 'хтось виграє 2:0', null, q * q + (1 - q) * (1 - q));
  }
  if (n >= 2) {
    // the likely first map known (the vetoes from both teams' maps): its own chance, half and half with the series' one-map chance
    const m1 = map1 ? (q + map1.p) / 2 : q, sub = map1 ? `карта 1 · ймовірно ${map1.map}` : 'карта 1';
    add('map1:1', `${t1} на карті 1`, sub, 1, m1);
    add('map1:2', `${t2} на карті 1`, sub, 2, 1 - m1);
  }
  return out;
}

/** The market key of a Telegram tip (its market + pick) for this match, or null. */
export function tipMarketKey(market: string, pick: string, t1: string, t2: string, same: (a: string, b: string) => boolean): string | null {
  const side = same(pick, t1) ? 1 : same(pick, t2) ? 2 : null;
  if (market === 'Match Winner' && side) return `win${side}`;
  if (/^Map 1 Winner$/.test(market) && side) return `map1:${side}`;
  if (/^Handicap \+1\.5$/.test(market) && side) return `h+1.5:${side}`;
  if (/^Handicap -1\.5$/.test(market) && side) return `m2-0:${side}`;
  if (market === 'Total Maps Over 2.5') return 'over2.5';
  if (market === 'Total Maps Under 2.5') return 'under2.5';
  return null;
}

export interface Risk {
  bank: number;          // the bank, in the admin's currency
  currency: 'UAH' | 'USD'; // the bank's currency (only how the sums are shown)
  kelly: number;         // the part of Kelly (0.25)
  maxPct: number;        // the most on one bet, % of the bank
  minEdge: number;       // % — doubled for BO1 and tier C/D
  minConf: number;       // 1–5
  perDay: number;        // the best N «Вигідний» a day
  noBo1: boolean;        // no BO1 at all
  noAgainstMove: boolean; // not against the price falling for the other side
}
export const DEFAULT_RISK: Risk = { bank: 10000, currency: 'UAH', kelly: 0.25, maxPct: 3, minEdge: 5, minConf: 3, perDay: 5, noBo1: false, noAgainstMove: true };
export function cleanRisk(x: Partial<Risk> | null | undefined): Risk {
  const r = { ...DEFAULT_RISK, ...(x || {}) };
  const num = (v: unknown, lo: number, hi: number, d: number) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  return {
    bank: num(r.bank, 0, 1e9, DEFAULT_RISK.bank), kelly: num(r.kelly, 0.05, 1, DEFAULT_RISK.kelly), maxPct: num(r.maxPct, 0.5, 25, DEFAULT_RISK.maxPct),
    minEdge: num(r.minEdge, 0, 50, DEFAULT_RISK.minEdge), minConf: Math.round(num(r.minConf, 1, 5, DEFAULT_RISK.minConf)), perDay: Math.round(num(r.perDay, 1, 50, DEFAULT_RISK.perDay)),
    currency: r.currency === 'USD' ? 'USD' : 'UAH',
    noBo1: !!r.noBo1, noAgainstMove: !!r.noAgainstMove,
  };
}

/** The stake, % of the bank: a part of Kelly, never above the cap; 0 when the bet does not pay. */
export function stakePct(p: number, c: number, risk: Risk): number {
  if (!(c > 1)) return 0;
  const f = (p * c - 1) / (c - 1);
  return f <= 0 ? 0 : Math.round(Math.min(risk.maxPct, f * risk.kelly * 100) * 10) / 10;
}

/** How sure the chance is: a ± range from how many independent sources there are, how far apart, how much history, BO1. */
export function sureness(srcs: number[], minGames: number, bo1: boolean): { range: number; conf: number } {
  const n = srcs.length;
  if (!n) return { range: 0.2, conf: 1 };
  const spread = n > 1 ? Math.max(...srcs) - Math.min(...srcs) : 0.1;
  let r = 0.14 / Math.sqrt(n) + spread / 3;
  if (minGames < 8) r += 0.03;
  if (bo1) r += 0.02;
  r = Math.min(0.2, Math.max(0.03, r));
  const conf = r <= 0.05 ? 5 : r <= 0.075 ? 4 : r <= 0.1 ? 3 : r <= 0.14 ? 2 : 1;
  return { range: Math.round(r * 1000) / 1000, conf };
}

export interface Decision { market: Market; verdict: 'value' | 'safe' | 'skip' | 'none'; why: string[] }
/** The best bet of the match under the limits: «Вигідний» — the biggest edge ≥ the threshold; else «Надійний» — the favourite's
 *  win at 70 %+ and a fair price; else «Пропустити» with the best there was (or «Немає кф» when nothing has a price). */
export function bestDecision(ms: Market[], o: { conf: number; bo1: boolean; lowTier: boolean; hard: boolean; movedAgainst: (m: Market) => boolean; risk: Risk }): Decision | null {
  const priced = ms.filter((m) => m.c != null && m.edge != null);
  if (!priced.length) return ms.length ? { market: ms[0], verdict: 'none', why: ['немає цін'] } : null;
  const minEdge = (o.risk.minEdge / 100) * (o.bo1 || o.lowTier ? 2 : 1);
  const why: string[] = [];
  if (o.risk.noBo1 && o.bo1) why.push('BO1 вимкнено');
  if (o.conf < o.risk.minConf) why.push(`довіра ${o.conf} з 5`);
  if (o.hard) why.push('мало даних або джерела розходяться');
  const ok = (m: Market) => !why.length && !(o.risk.noAgainstMove && o.movedAgainst(m)) && m.p >= 0.4;
  const sorted = [...priced].sort((a, b) => (b.edge ?? -1) - (a.edge ?? -1));
  const value = sorted.find((m) => (m.edge ?? -1) >= minEdge && ok(m));
  if (value) return { market: value, verdict: 'value', why };
  const fav = priced.filter((m) => m.key === 'win1' || m.key === 'win2').sort((a, b) => b.p - a.p)[0];
  if (fav && fav.p >= 0.7 && (fav.edge ?? -1) >= -0.02 && ok(fav) && !o.bo1 && !o.lowTier) return { market: fav, verdict: 'safe', why };
  if (sorted[0] && o.risk.noAgainstMove && o.movedAgainst(sorted[0])) why.push('кф рухається проти');
  return { market: sorted[0], verdict: 'skip', why };
}

// ── maps: each team's maps over 3 months → the likely vetoes and the chance on each map (CS2) ──
export interface MapStat { n: number; w: number }
export interface MapRow { map: string; a: MapStat; b: MapStat; tag: string | null; p: number | null }
export interface MapPlan { rows: MapRow[]; likely: string[] }
const wr = (s: MapStat | undefined) => ((s?.w ?? 0) + 1) / ((s?.n ?? 0) + 2);
/** Team A's chance on a map from both teams' win rates there (log5, smoothed); null when neither played it. */
export function mapEdge(a: MapStat | undefined, b: MapStat | undefined): number | null {
  if (!(a?.n || b?.n)) return null;
  const x = wr(a), y = wr(b);
  return Math.round(((x * (1 - y)) / (x * (1 - y) + y * (1 - x))) * 1000) / 1000;
}
/** The likely veto (team 1 bans and picks first, as most brackets seed it): each bans its least played map, picks its best one,
 *  the last map left is the decider. BO1: bans until one map is left. Tags: «бан A», «пік B», «вирішальна». */
export function mapPlan(pool: string[], a: Map<string, MapStat>, b: Map<string, MapStat>, bo: number): MapPlan {
  const left = [...pool], tag = new Map<string, string>(), likely: string[] = [];
  const st = (side: 'A' | 'B') => (side === 'A' ? a : b);
  const ban = (side: 'A' | 'B') => {
    if (left.length <= 1) return;
    const m = [...left].sort((x, y) => (st(side).get(x)?.n ?? 0) - (st(side).get(y)?.n ?? 0) || wr(st(side).get(x)) - wr(st(side).get(y)))[0];
    left.splice(left.indexOf(m), 1); tag.set(m, `бан ${side}`);
  };
  const pickOne = (side: 'A' | 'B') => {
    if (left.length <= 1) return;
    const played = left.filter((x) => (st(side).get(x)?.n ?? 0) >= 2);
    const m = [...(played.length ? played : left)].sort((x, y) => wr(st(side).get(y)) - wr(st(side).get(x)) || (st(side).get(y)?.n ?? 0) - (st(side).get(x)?.n ?? 0))[0];
    left.splice(left.indexOf(m), 1); tag.set(m, `пік ${side}`); likely.push(m);
  };
  if (pool.length >= 3) {
    if (bo >= 2) {
      ban('A'); ban('B'); pickOne('A'); pickOne('B');
      if (bo >= 5) { pickOne('A'); pickOne('B'); }
      while (left.length > 1) { ban(tag.size % 2 ? 'B' : 'A'); }
    } else { while (left.length > 1) ban([...tag.values()].filter((t) => t.startsWith('бан')).length % 2 ? 'B' : 'A'); }
    if (left[0]) { tag.set(left[0], 'вирішальна'); likely.push(left[0]); }
  }
  const rows = pool.map((map) => ({ map, a: a.get(map) ?? { n: 0, w: 0 }, b: b.get(map) ?? { n: 0, w: 0 }, tag: tag.get(map) ?? null, p: mapEdge(a.get(map), b.get(map)) }));
  return { rows, likely };
}
