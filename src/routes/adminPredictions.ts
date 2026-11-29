import { Hono } from 'hono';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { predictionsReport } from '../services/predictor';

const pr = new Hono();

/** GET /api/admin/predictions — the upcoming matches with our chance and verdict; the settled ones: calibration, ROI by verdict, the weights. */
pr.get('/admin/predictions', requireAuth, requireAdmin, async (c) => {
  try { return c.json(await predictionsReport()); }
  catch (e) { return c.json({ error: (e as Error).message }, 500); }
});

export default pr;
