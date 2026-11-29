import { describe, expect, it } from 'vitest';
import { sameCaption } from './tgSources';

describe('sameCaption', () => {
  it('the same words, other spaces / emoji / case', () => {
    expect(sameCaption('🇺🇦Navi - PV👉 фора +3.5', 'navi - pv фора +3.5')).toBe(true);
    expect(sameCaption('фора PV +3.5', 'фора PV -3.5')).toBe(false); // the handicap's sign matters
    expect(sameCaption('Ставка  на NAVI 1.85 🔥', 'ставка на navi 1.85')).toBe(true);
    expect(sameCaption(null, '')).toBe(true);
  });
  it('another tip under the same picture is not the same', () => {
    expect(sameCaption('Очень нравится как играют австралийцы', 'Хорошую игру показывают австралийцы, очень круто стреляют')).toBe(false);
  });
});
