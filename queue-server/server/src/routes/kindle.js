// Mounted at /api/kindle — an article from the browser to his Kindle (services/kindle.js).
import { Router } from 'express';
import { kindleSettings, saveKindleSettings, sendArticleToKindle } from '../services/kindle.js';

export function kindleRoutes() {
  const router = Router();
  router.get('/settings', (_req, res) => res.json(kindleSettings()));
  router.put('/settings', (req, res) => {
    const { to, from, pass } = req.body || {};
    for (const v of [to, from]) if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())) return res.status(400).json({ error: 'That is not an email address.' });
    res.json(saveKindleSettings({ to, from, pass }));
  });
  router.post('/send', async (req, res) => {
    const a = req.body?.article;
    if (!a || !a.xhtml) return res.status(400).json({ error: 'No article came with the request.' });
    try { res.json(await sendArticleToKindle(a)); }
    catch (e) { res.status(502).json({ error: e.message || 'Could not send.' }); }
  });
  return router;
}
