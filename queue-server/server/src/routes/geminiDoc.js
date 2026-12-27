// Mounted at /api/gemini-doc — the Google Doc his Gemini skill reads (services/geminiDoc.js).
import { Router } from 'express';
import { geminiDocSettings, saveGeminiDocSettings, pushGeminiDoc } from '../services/geminiDoc.js';

export function geminiDocRoutes() {
  const router = Router();
  router.get('/settings', (_req, res) => res.json(geminiDocSettings()));
  router.put('/settings', (req, res) => {
    const { url, key } = req.body || {};
    if (url && !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(String(url).trim())) return res.status(400).json({ error: 'That is not a Google script address (it ends in /exec).' });
    res.json(saveGeminiDocSettings({ url, key }));
  });
  router.post('/push', async (_req, res) => res.json(await pushGeminiDoc({ force: true })));
  return router;
}
