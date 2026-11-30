import { Hono } from 'hono';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { pool } from '../db/client';
import { getRisk, predictionDetail, predictionsReport, setRisk } from '../services/predictor';
import { archiveStatus, refreshArchive } from '../services/archiveFeed';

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

/** GET /api/admin/predictions/:id — one match: maps, form, who played the day before. */
pr.get('/admin/predictions/:id', requireAuth, requireAdmin, async (c) => {
  const d = await predictionDetail(c.req.param('id') || '').catch(() => null);
  return d ? c.json(d) : c.json({ error: 'Матчу немає' }, 404);
});

export default pr;
