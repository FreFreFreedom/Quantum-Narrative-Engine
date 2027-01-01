// Mounted at /api/kindle — an article from the browser to his Kindle (services/kindle.js).
import express, { Router } from 'express';
import { kindleSettings, saveKindleSettings, sendArticleToKindle, sendFileToKindle, checkKindle, unzip } from '../services/kindle.js';
import { keepOnShelf, shelfList, shelfFile, shelfCover, dropFromShelf } from '../services/kindleShelf.js';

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
    try { res.json(await sendArticleToKindle(a)); }
    catch (e) { res.status(502).json({ error: e.message || 'Could not send.' }); }
  });
  // The file itself as the body (an EPUB, or a scanned PDF sent as it is).
  router.post('/file', express.raw({ type: 'application/octet-stream', limit: '40mb' }), async (req, res) => {
    const kind = String(req.query.kind || ''), name = String(req.query.name || '').slice(0, 200);
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'No file came with the request.' });
    try { res.json(await sendFileToKindle(req.body, kind, name)); }
    catch (e) { res.status(502).json({ error: e.message || 'Could not send.' }); }
  });
  // His books on the Mac (services/kindleShelf.js), read in the extension's books.html.
  router.get('/shelf', (_req, res) => res.json({ books: shelfList() }));
  router.get('/shelf/:id', (req, res) => {
    const f = shelfFile(req.params.id);
    if (!f) return res.status(404).json({ error: 'That book is not on the shelf.' });
    res.type('application/epub+zip').sendFile(f);
  });
  router.get('/shelf/:id/cover', (req, res) => {
    const c = shelfCover(req.params.id);
    if (!c) return res.status(404).json({ error: 'No cover.' });
    res.type(c.type).sendFile(c.file);
  });
  router.delete('/shelf/:id', (req, res) => res.json({ ok: dropFromShelf(req.params.id) }));
  // Onto the shelf only, no mail.
  router.post('/shelf', express.raw({ type: 'application/octet-stream', limit: '40mb' }), (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'No file came with the request.' });
    let kept = null;
    try { kept = keepOnShelf(req.body, unzip(req.body), String(req.query.name || '').replace(/\.epub$/i, '').slice(0, 200)); } catch (e) { return res.status(400).json({ error: e.message }); }
    if (!kept) return res.status(507).json({ error: 'The book could not be kept.' });
    res.json({ ok: true, ...kept });
  });
  return router;
}
