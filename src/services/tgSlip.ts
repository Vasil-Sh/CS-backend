/**
 * A bookmaker's slip read without the AI: OCR text of the screenshot → match, market, pick, odds (and the money — slipFromOcr).
 * Bookmakers print the bet in a fixed form: «Карта 2. Победитель, NiP 1.52», «Победитель матча: Spirit», «Фора, MOUZ -1.5»,
 * «Тотал карт больше 2.5», «Map 1 Winner — Vitality», «Handicap NAVI -1.5». Only a full, unambiguous reading is returned:
 * the match of our feed (both teams in the text), a market we settle, the pick one of its teams, the odds (printed, or payout ÷ stake).
 * Rounds on a map (handicap, total) are read too; individual totals and expresses are left to the AI.
 */
import { normalizeTeam } from '../utils/matchUtils';
import { slipFromOcr } from './tgOcr';
import { NO_OT, parseTgPost, type TgCandidate, type TgParsed } from './tgPostParser';

const ODD = String.raw`(\d{1,2}[.,]\d{2})`;
const near = (a: string, b: string) => { const x = normalizeTeam(a), y = normalizeTeam(b); return !!x && !!y && (x === y || (Math.min(x.length, y.length) >= 3 && (x.includes(y) || y.includes(x)))); };

/** The bet line of the slip as {map?, kind, rest (the words after the market), line?, over?, odds?}. */
function betLine(text: string): { map: number | null; kind: 'win' | 'hcp' | 'total'; rest: string; line?: number; over?: boolean; odds: number | null } | null {
  for (const raw of text.split('\n')) {
    const l = raw.replace(/\s+/g, ' ').trim();
    const mp = /(?:^|\s)(?:карта|map)\s*#?([1-5])\b[.:,]?\s*/i.exec(l);
    const map = mp ? Number(mp[1]) : null;
    const tail = mp ? l.slice(mp.index + mp[0].length) : l;
    const odds = (() => { const m = new RegExp(`${ODD}\\s*$`).exec(tail); return m ? Number(m[1].replace(',', '.')) : null; })();
    const body = tail.replace(new RegExp(`\\s*${ODD}\\s*$`), '');
    let m: RegExpExecArray | null;
    // BetBoom / bet history: the team first — «B8 - Победа на карте #2», «Liquid - Фора по картам +1.5 (BO3)»,
    // «Natus Vincere - Фора по раундам -2.5 на карте #3», «FlyQuest - Победа в матче»
    if ((m = /^(.{2,40}?)\s+[-–—]\s+(победа|перемога|фора)(.*)$/i.exec(l))) {
      const team = m[1].trim(), what = `${m[2]}${m[3]}`.toLowerCase(), o = (() => { const x = new RegExp(`${ODD}\\s*$`).exec(what); return x ? Number(x[1].replace(',', '.')) : null; })();
      const mn = /на\s+карт[еіу]\s*#?\s*([1-5])/.exec(what), n = mn ? Number(mn[1]) : null;
      const ln = /(?:по\s+(?:картам|раундам)|по\s+карт\S*)?\s*\(?([+\-−–]?\s?\d+[.,]5)\)?/.exec(what.replace(/#\s*\d|bo\d/gi, ''));
      if (/^(победа|перемога)/.test(what)) return { map: n, kind: 'win', rest: team, odds: o };
      if (/^фора/.test(what) && ln) return { map: /раунд/.test(what) ? n : null, kind: 'hcp', rest: team, line: Number(ln[1].replace(/[−–]/, '-').replace(/\s/g, '').replace(',', '.')), odds: o };
    }
    // Fonbet / 1xBet / Pari shorthand: «Ф1(-1.5)», «Фора 2 (+1.5)», «ТБ(2.5)», «ТМ 2.5», «П1»
    if ((m = /^(?:ф|фора)\s*([12])\s*\(?\s*([+\-−–]?\s?\d+[.,]5)\s*\)?/i.exec(body))) return { map, kind: 'hcp', rest: `П${m[1]}`, line: Number(m[2].replace(/[−–]/, '-').replace(/\s/g, '').replace(',', '.')), odds };
    if ((m = /^т\s*([бм])\s*\(?\s*(\d+[.,]5)\s*\)?/i.exec(body))) return { map, kind: 'total', rest: '', over: /б/i.test(m[1]), line: Number(m[2].replace(',', '.')), odds };
    if ((m = /^п\s?([12])(?![\d.,])/i.exec(body))) return { map, kind: 'win', rest: `П${m[1]}`, odds };
    if ((m = /^(?:победитель|переможець|победа|перемога|исход|winner|match winner)(?:\s+матча|\s+матчу)?(?![а-яіїєa-z])[\s,:—–-]*(.*)$/i.exec(body))) return { map, kind: 'win', rest: m[1], odds };
    if ((m = /^(?:фора|handicap)(?![а-яіїєa-z])[\s,:—–-]*(.*?)\s*\(?([+\-−–]?\s?\d+[.,]5)\)?$/i.exec(body))) return { map, kind: 'hcp', rest: m[1], line: Number(m[2].replace(/[−–]/, '-').replace(/\s/g, '').replace(',', '.')), odds };
    if ((m = /^(?:тотал(?:\s+карт)?|total(?:\s+maps)?)(?![а-яіїєa-z])[\s,:—–-]*(больше|меньше|більше|менше|over|under|бол\.?|мен\.?)\s*\(?(\d+[.,]5)\)?/i.exec(body))) return { map, kind: 'total', rest: '', over: /больш|більш|over|бол/i.test(m[1]), line: Number(m[2].replace(',', '.')), odds };
  }
  return null;
}

/** The slip's bet, if the OCR text gives all of it — else null (the AI reads it). */
export function slipBet(ocr: string, postedAt: string, cands: TgCandidate[]): Extract<TgParsed, { kind: 'bet' }> | null {
  // an express (several events on one slip) is left to the AI: it lists every leg
  if (/экспресс|експрес|express|parlay|multi ?bet|систем[аи]/i.test(ocr) || /(?:событи[яей]|поді[їя]|events?)\s*\(?\s*[2-9]/i.test(ocr)) return null;
  const b = betLine(ocr);
  if (!b) return null;
  // the match: both teams of a feed match in the text (the generic parser finds it)
  const p = parseTgPost(`${ocr}\nставка на`, postedAt, cands); // «ставка на» — so the parser looks for the match even when it does not know the market words
  const match = p.kind === 'bet' || p.kind === 'unknown' ? p.match : undefined;
  if (!match) return null; // a match of our feed, or the pair the post names («M80 - 100 Thieves»: linked to the feed by our check later)
  const money = slipFromOcr(ocr);
  const fromMoney = money?.payout && money.stake ? Math.round((money.payout / money.stake) * 100) / 100 : null;
  const odds = b.odds != null && b.odds >= 1.01 && b.odds <= 20 ? b.odds : fromMoney;
  if (odds == null || odds < 1.01 || odds > 50) return null;
  // the printed odds and payout ÷ stake disagree: OCR misread one of them — the printed odds win when they look real
  const side = (s: string) => {
    const one = [match.team1, ...(match.aliases1 || [])].some((n) => near(s, n)), two = [match.team2, ...(match.aliases2 || [])].some((n) => near(s, n));
    return one === two ? 0 : one ? 1 : 2;
  };
  if (b.kind === 'total') {
    if (b.map) return { kind: 'bet', match, market: `Map ${b.map} Total ${b.over ? 'Over' : 'Under'} ${b.line}`, pick: '', odds }; // rounds on a map
    return { kind: 'bet', match, market: `Total Maps ${b.over ? 'Over' : 'Under'} ${b.line}`, pick: '', odds };
  }
  const s = side(b.rest.replace(/^(?:п|w|p)\s?([12])$/iu, (_x, d: string) => (d === '1' ? match.team1 : match.team2)));
  if (!s) return null;
  const pick = s === 1 ? match.team1 : match.team2;
  if (b.kind === 'win') return { kind: 'bet', match, market: b.map ? `Map ${b.map} Winner${NO_OT.test(ocr) ? ' (no OT)' : ''}` : 'Match Winner', pick, odds };
  if (b.line == null) return null;
  // on a map — rounds («Карта 3. Фора, Chinggis Warriors 4.5»: printed without «+»)
  if (b.map) return { kind: 'bet', match, market: `Map ${b.map} Handicap ${b.line < 0 ? '-' : '+'}${Math.abs(b.line)}`, pick, odds };
  if (Math.abs(b.line) > 2.5) return null;
  return { kind: 'bet', match, market: `Handicap ${b.line > 0 ? '+' : ''}${b.line}`, pick, odds };
}

/** The bookmaker's id of the bet printed on the slip («ID ставки: 2739506036443500835», «ID 423148907», «Купон № 12345678»):
 *  the same id posted again is the same bet; another id is another bet. */
export function slipIdOf(text: string): string | null {
  const m = /(?:id\s*ставки|id\s*купона|номер\s*(?:ставки|купона)|купон\s*№|ставка\s*№|bet\s*id|ticket\s*id|(?<![\p{L}])id)\s*[:#№]?\s*(\d{6,20})(?!\d)/iu.exec(text || '');
  return m ? m[1] : null;
}

/** One bet over two markets («Победитель & первая половина», «Карта 2 + тотал»): we do not settle those yet. */
export function comboOf(text: string): string | null {
  const t = (text || '').toLowerCase();
  if (/(победитель|переможець|winner|п[12])\s*(?:&|\+|и|і|and)\s*(?:перв\S*\s+половин|first\s+half|тотал|total|фора)/i.test(t)) return 'Комбінована ставка (переможець + ще умова)';
  if (/(перв\S*|друг\S*|втор\S*)\s+половин\S*|first half|second half|пистолетн|pistol/i.test(t)) return 'Ставка на половину карти чи пістолетний раунд';
  return null;
}

/** The bookmaker a slip comes from, by its marks in the OCR / AI text (logo text, its own words). */
const BOOKS: [string, RegExp][] = [
  ['1win', /(?<![\da-z])1\s?win(?![a-z])|продать за \d/i], ['BC.Game', /bc\.?\s?game/i], ['1xBet', /1\s?x\s?bet|1хбет/i], ['Fonbet', /fon\s?bet|фонбет/i],
  ['Pari', /(?<![\p{L}])(pari|пари)(?:\.ru)?(?![\p{L}])(?!vision)/iu], ['Winline', /winline|винлайн/i], ['Melbet', /melbet|мелбет/i], ['GGBet', /gg\.?bet/i],
  ['BetBoom', /betboom|бетбум/i], ['Roobet', /roobet/i], ['Rainbet', /rainbet/i], ['Leon', /(?<![\p{L}])leon(?:bets)?(?![\p{L}])|леон(?![\p{L}])/iu], ['Stake', /stake\.com/i], ['Parimatch', /parimatch|париматч/i], ['Favbet', /favbet|фавбет/i], ['Bet365', /bet\s?365/i],
];
/** One name per bookmaker («BC.GAME», «Bc.Game» → «BC.Game»; «BETBOOM» → «BetBoom»): what the reader wrote, or as it was. */
export function bookName(s: string | null | undefined): string | null {
  const t = (s || '').trim();
  if (!t) return null;
  return bookmakerOf(t) ?? t.slice(0, 30);
}
export function bookmakerOf(text: string): string | null {
  for (const [name, re] of BOOKS) if (re.test(text || '')) return name;
  return null;
}
