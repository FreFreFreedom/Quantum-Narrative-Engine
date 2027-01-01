// Mounted at /api/kindle — an article from the browser to his Kindle (services/kindle.js).
import express, { Router } from 'express';
import { createHash } from 'node:crypto';
import { kindleSettings, saveKindleSettings, sendArticleToKindle, sendFileToKindle, checkKindle } from '../services/kindle.js';

// The same thing twice is refused (his ask, 2027-01-01). The words decide, never the title:
// the title is written by a model and changes at every send. The last 60 sends are kept, in
// memory: a restart forgets them, which is harmless.
const SAME_WINDOW_MS = 12 * 60 * 60 * 1000;
const sent = new Map();   // hash -> { at, pending }
const fingerprint = (x) => createHash('sha256').update(x).digest('hex');
const words = (html) => String(html || '').replace(/<[^>]+>/g, ' ').replace(/&[#\w]+;/g, ' ').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// No words at all (a page of pictures): the page itself decides.
export const articleKey = (a) => {
  const body = [a.xhtml, ...(Array.isArray(a.chapters) ? a.chapters.map((c) => c?.xhtml || c?.html || '') : [])].join(' ');
  return fingerprint(words(body) || JSON.stringify([a.xhtml || '', a.chapters || null]));
};
function claim(hash) {
  const was = sent.get(hash);
  if (was && (was.pending || Date.now() - was.at < SAME_WINDOW_MS)) return false;
  sent.delete(hash); sent.set(hash, { at: Date.now(), pending: true });
  if (sent.size > 60) sent.delete(sent.keys().next().value);
  return true;
}
const settle = (hash, ok) => { if (ok) sent.set(hash, { at: Date.now(), pending: false }); else sent.delete(hash); };
const ALREADY = { error: 'Already sent to your Kindle.', duplicate: true };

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
    const h = articleKey(a);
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
