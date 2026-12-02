import { Hono } from 'hono';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { pool } from '../db/client';
import { getRisk, predictionDetail, predictionsReport, setRisk } from '../services/predictor';
import { archiveStatus, refreshArchive } from '../services/archiveFeed';
import { addMyBet, deleteMyBet, myBetsReport, setMyBank } from '../services/myBets';

const pr = new Hono();

/** GET /api/admin/predictions — the upcoming matches with our chance and verdict; the settled ones: calibration, ROI by verdict, the weights. */
pr.get('/admin/predictions', requireAuth, requireAdmin, async (c) => {
  try { return c.json(await predictionsReport()); }
  catch (e) { return c.json({ error: (e as Error).message }, 500); }
});

/** GET/PUT /api/admin/predictions/risk — the bank, the part of Kelly, the caps and the protections. */
pr.get('/admin/predictions/risk', requireAuth, requireAdmin, async (c) => c.json(await getRisk()));
pr.put('/admin/predictions/risk', requireAuth, requireAdmin, async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object') return c.json({ error: 'Порожній запит' }, 400);
  const r = await setRisk(body);
  const u = c.get('user') as { userId: number; username: string };
  void pool.query(`INSERT INTO admin_audit_log(actor_id, actor_name, action, target, details, status) VALUES($1,$2,'PUT','/admin/predictions/risk',$3,'success')`, [u.userId, u.username, JSON.stringify(r)])
    .catch((e) => console.warn('[predictions] audit failed:', (e as Error).message));
  return c.json(r);
});

/** GET /api/admin/predictions/archive — the long history: matches per game, the oldest date, the CS2 tournaments read, transfers, the patch. */
pr.get('/admin/predictions/archive', requireAuth, requireAdmin, async (c) => c.json(await archiveStatus()));
/** POST /api/admin/predictions/archive — run the loaders now (each keeps its own gentle pace). */
pr.post('/admin/predictions/archive', requireAuth, requireAdmin, async (c) => {
  void refreshArchive(true).catch(() => {});
  return c.json({ ok: true });
});

const audit = (c: { get: (k: 'user') => unknown }, action: string, target: string, details: unknown) => {
  const u = c.get('user') as { userId: number; username: string };
  void pool.query(`INSERT INTO admin_audit_log(actor_id, actor_name, action, target, details, status) VALUES($1,$2,$3,$4,$5,'success')`, [u.userId, u.username, action, target, JSON.stringify(details)])
    .catch((e) => console.warn('[predictions] audit failed:', (e as Error).message));
};
/** GET /api/admin/my-bets — «Мої ставки»: the bets, the bank, ROI, CLV, the advised ones against the others. */
pr.get('/admin/my-bets', requireAuth, requireAdmin, async (c) => {
  try { return c.json(await myBetsReport((c.get('user') as { username: string }).username)); } catch (e) { return c.json({ error: (e as Error).message }, 500); }
});
/** PUT /api/admin/my-bank {bank, currency} — the admin's own bank (each admin / owner keeps theirs). */
pr.put('/admin/my-bank', requireAuth, requireAdmin, async (c) => {
  const b = await c.req.json().catch(() => null) as { bank?: number; currency?: string } | null;
  try {
    const v = await setMyBank((c.get('user') as { username: string }).username, { bank: Number(b?.bank), currency: String(b?.currency || 'UAH') });
    audit(c, 'PUT', '/admin/my-bank', v);
    return c.json(v);
  } catch (e) { return c.json({ error: (e as Error).message }, 400); }
});
/** POST /api/admin/my-bets {matchId, key, odds, stake} | {legs: [{matchId, key, odds}] (2–10), stake} — «Я поставив» (ординар / експрес). */
pr.post('/admin/my-bets', requireAuth, requireAdmin, async (c) => {
  const b = await c.req.json().catch(() => null) as { matchId?: string; key?: string; odds?: number; stake?: number; legs?: { matchId: string; key: string; odds: number }[] } | null;
  if (!b || (!b.legs?.length && (!b.matchId || !b.key))) return c.json({ error: 'Порожній запит' }, 400);
  try {
    const u = c.get('user') as { username: string };
    const bet = await addMyBet({ matchId: b.matchId, key: b.key, odds: Number(b.odds), stake: Number(b.stake), legs: b.legs?.slice(0, 11).map((l) => ({ matchId: String(l.matchId), key: String(l.key), odds: Number(l.odds) })) }, u.username);
    audit(c, 'POST', '/admin/my-bets', bet);
    return c.json(bet);
  } catch (e) { return c.json({ error: (e as Error).message }, 400); }
});
/** DELETE /api/admin/my-bets/:id */
pr.delete('/admin/my-bets/:id', requireAuth, requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  if (!(await deleteMyBet(id, (c.get('user') as { username: string }).username))) return c.json({ error: 'Ставки немає' }, 404);
  audit(c, 'DELETE', `/admin/my-bets/${id}`, {});
  return c.json({ ok: true });
});

/** GET /api/admin/predictions/:id — one match: maps, form, who played the day before. */
pr.get('/admin/predictions/:id', requireAuth, requireAdmin, async (c) => {
  const d = await predictionDetail(c.req.param('id') || '').catch(() => null);
  return d ? c.json(d) : c.json({ error: 'Матчу немає' }, 404);
});

export default pr;
