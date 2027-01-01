// Mounted at /api/kindle — an article from the browser to his Kindle (services/kindle.js).
import express, { Router } from 'express';
import { createHash } from 'node:crypto';
import { kindleSettings, saveKindleSettings, sendArticleToKindle, sendFileToKindle, checkKindle } from '../services/kindle.js';

// The same thing twice in a row is refused (his ask, 2027-01-01: a double send by accident).
// Kept for the last send only, in memory: a restart forgets it, which is harmless.
const SAME_WINDOW_MS = 12 * 60 * 60 * 1000;
let last = null;   // { hash, at, pending }
const fingerprint = (x) => createHash('sha256').update(x).digest('hex');
function claim(hash) {
  if (last && last.hash === hash && (last.pending || Date.now() - last.at < SAME_WINDOW_MS)) return false;
  last = { hash, at: Date.now(), pending: true };
  return true;
}
const settle = (hash, ok) => { if (!last || last.hash !== hash) return; if (ok) { last.pending = false; last.at = Date.now(); } else last = null; };
const ALREADY = { error: 'Already sent: this is the same as your last send.', duplicate: true };

export function kindleRoutes() {
  const router = Router();
  router.get('/settings', (_req, res) => res.json(kindleSettings()));
  router.put('/settings', (req, res) => {
    const { to, from, pass, relay, secret } = req.body || {};
    if (relay && !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(relay.trim())) return res.status(400).json({ error: 'That is not a Google script address (it ends in /exec).' });
    for (const v of [to, from]) if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())) return res.status(400).json({ error: 'That is not an email address.' });
    res.json(saveKindleSettings({ to, from, pass, relay, secret }));
  });
  router.post('/check', async (_req, res) => res.json(await checkKindle()));
  router.post('/send', async (req, res) => {
    const a = req.body?.article;
    if (!a || !(a.xhtml || (Array.isArray(a.chapters) && a.chapters.length))) return res.status(400).json({ error: 'No article came with the request.' });
    const h = fingerprint(JSON.stringify([a.title || '', a.xhtml || '', a.chapters || null]));
    if (!claim(h)) return res.status(409).json(ALREADY);
    try { const r = await sendArticleToKindle(a); settle(h, true); res.json(r); }
    catch (e) { settle(h, false); res.status(502).json({ error: e.message || 'Could not send.' }); }
  });
  // The file itself as the body (an EPUB, or a scanned PDF sent as it is).
  router.post('/file', express.raw({ type: 'application/octet-stream', limit: '40mb' }), async (req, res) => {
    const kind = String(req.query.kind || ''), name = String(req.query.name || '').slice(0, 200);
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'No file came with the request.' });
    const h = fingerprint(req.body);
    if (!claim(h)) return res.status(409).json(ALREADY);
    try { const r = await sendFileToKindle(req.body, kind, name); settle(h, true); res.json(r); }
    catch (e) { settle(h, false); res.status(502).json({ error: e.message || 'Could not send.' }); }
  });
  return router;
}
