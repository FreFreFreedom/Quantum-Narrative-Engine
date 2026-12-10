// Mounted at /api/ext-backup — a copy, on the server, of what the Edge extension
// keeps only in the browser (first: his saved YouTube Music moments, 2026-12-09).
// The browser copy dies with the extension if it is ever removed or its folder
// moves; this one does not, and the extension restores from it when it starts empty.
import { Router } from 'express';

let db = null;
export function bindExtBackup(database) {
  db = database;
  db.exec(`CREATE TABLE IF NOT EXISTS ext_backups (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL)`);
}

const KEY = /^[a-z0-9-]{1,60}$/;

export function extBackupRoutes() {
  const router = Router();
  router.get('/:key', (req, res) => {
    if (!KEY.test(req.params.key)) return res.status(400).json({ error: 'bad_key' });
    const row = db.prepare(`SELECT data, updated_at FROM ext_backups WHERE key=?`).get(req.params.key);
    res.json(row ? { items: JSON.parse(row.data), updated_at: row.updated_at } : { items: null });
  });
  router.put('/:key', (req, res) => {
    if (!KEY.test(req.params.key)) return res.status(400).json({ error: 'bad_key' });
    const items = req.body?.items;
    if (!Array.isArray(items)) return res.status(400).json({ error: 'items_required' });
    const at = new Date().toISOString();
    db.prepare(`INSERT INTO ext_backups (key, data, updated_at) VALUES (?,?,?)
      ON CONFLICT(key) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at`).run(req.params.key, JSON.stringify(items), at);
    res.json({ ok: true, count: items.length, updated_at: at });
  });
  return router;
}
