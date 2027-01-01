// An article open in the browser, sent to his Kindle as an EPUB (2026-12-13).
// The QNE extension pulls the article out of the page (Mozilla's Readability) and
// posts it here already as XHTML; this file fetches its pictures, packs the EPUB
// and mails it to his @kindle.com address from his own Gmail (an app password he
// made himself). Settings live in app_kv under 'kindle'; the password never leaves
// the server once saved.
//
// Format rule from his Kindle books: the CSS carries NO line-height anywhere —
// Kindle owns line spacing, and a CSS line-height makes a page turn cut or repeat
// a line. Indented paragraphs, no gaps between them, like a printed book.
import zlib from 'node:zlib';
import { keepOnShelf } from './kindleShelf.js';

let db = null;
const KEY = 'kindle';

export function bindKindle(database) {
  db = database;
  db.exec(`CREATE TABLE IF NOT EXISTS app_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);
}

function readSettings() {
  const row = db.prepare(`SELECT value FROM app_kv WHERE key=?`).get(KEY);
  try { return row ? JSON.parse(row.value) : {}; } catch { return {}; }
}

export function kindleSettings() {
  const s = readSettings();
  return { to: s.to || '', from: s.from || '', hasPassword: !!s.pass, relay: s.relay || '', hasSecret: !!s.secret };
}

export function saveKindleSettings({ to, from, pass, relay, secret } = {}) {
  const s = readSettings();
  if (typeof relay === 'string') s.relay = relay.trim();
  if (typeof secret === 'string' && secret.trim()) s.secret = secret.trim();
  if (typeof to === 'string') s.to = to.trim();
  if (typeof from === 'string') s.from = from.trim();
  if (typeof pass === 'string' && pass.trim()) s.pass = pass.replace(/\s+/g, '');
  db.prepare(`INSERT INTO app_kv (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`)
    .run(KEY, JSON.stringify(s));
  return kindleSettings();
}

// ---------------------------------------------------------------- zip (EPUB)
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

// mimetype first and stored, as the EPUB rule demands; the rest deflated.
function zip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const store = f.name === 'mimetype' || /\.(jpe?g|png|gif)$/i.test(f.name);
    const body = store ? raw : zlib.deflateRawSync(raw, { level: 9 });
    const crc = crc32(raw), method = store ? 0 : 8;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(0, 10); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, name, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10); ch.writeUInt32LE(0, 12); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// ---------------------------------------------------------------- EPUB
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unesc = s => String(s).replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

// Same look as his Kindle books (kbook.py): serif, justified, indented paragraphs
// with none after a heading, quiet centred chapter titles, a title page.
const CSS = `
body { font-family: serif; font-size: 1.25em; margin: 0 4%; }
.tp { text-align: center; margin: 3em 0 2.4em; }
.tp.own { page-break-after: always; }
.tt { font-size: 1.8em; margin-bottom: .4em; }
.ta { letter-spacing: .2em; text-transform: uppercase; font-size: .85em; margin-bottom: .6em; }
.ts { font-style: italic; font-size: .85em; }
p { margin: 0; text-indent: 1.4em; text-align: justify; }
h1, h2 { font-size: 1.45em; text-align: center; margin: 2.2em 0 1.4em; font-weight: normal; letter-spacing: .02em; }
h1.ch, h2.ch { page-break-before: always; }
h3, h4, h5, h6 { font-size: 1.1em; text-align: center; margin: 1.6em 0 .8em; font-weight: bold; }
h1 + p, h2 + p, h3 + p, h4 + p, h5 + p, h6 + p, hr + p, figure + p, blockquote + p, ul + p, ol + p, .tp + p { text-indent: 0; margin-top: .6em; }
blockquote { margin: 1em 1.5em; font-style: italic; }
blockquote p, li p, td p, figcaption { text-indent: 0; }
figure { margin: 1.2em 0; text-align: center; page-break-inside: avoid; }
img { max-width: 100%; height: auto; }
figcaption { font-size: .85em; font-style: italic; }
pre { white-space: pre-wrap; font-size: .85em; }
ul, ol { margin: .6em 0 .6em 1.2em; }
hr { border: 0; text-align: center; margin: 1.2em 0; }
hr:after { content: "\\2042"; }
a { color: inherit; }
`;

const EXT = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif' };

async function fetchImage(src) {
  if (!/^https?:\/\//i.test(src)) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch(src, { signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/131 Safari/537.36', Accept: 'image/jpeg,image/png,image/gif;q=0.9,*/*;q=0.5' } });
    if (!r.ok) return null;
    const type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const ext = EXT[type];
    if (!ext) return null; // webp/avif/svg: older Kindles cannot show them
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 3 * 1024 * 1024 || buf.length < 200) return null;
    return { buf, ext, type: type === 'image/jpg' ? 'image/jpeg' : type };
  } catch { return null; } finally { clearTimeout(timer); }
}

// One article (a.xhtml) or a whole book (a.chapters = [{title, xhtml}], from a PDF).
export async function buildEpub(a) {
  const title = String(a.title || 'Article').trim().slice(0, 300);
  const author = String(a.byline || '').trim().slice(0, 200);
  const lang = /^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(a.lang || '') ? a.lang : 'en';
  const strip = x => String(x || '').replace(/^<div xmlns="http:\/\/www\.w3\.org\/1999\/xhtml"/, '<div');
  let chapters = Array.isArray(a.chapters) && a.chapters.length
    ? a.chapters.map(c => ({ title: String(c.title || '').slice(0, 200), xhtml: strip(c.xhtml) })).filter(c => c.xhtml.trim())
    : [{ title, xhtml: strip(a.xhtml) }];
  if (!chapters.length || !chapters.some(c => c.xhtml.replace(/<[^>]+>/g, '').trim())) throw new Error('empty_article');
  const book = chapters.length > 1;

  // Pictures: fetched here, packed in; one that fails is dropped from the text.
  const all = chapters.map(c => c.xhtml).join('');
  const srcs = [...new Set([...all.matchAll(/<img\b[^>]*?\bsrc="([^"]+)"/g)].map(m => m[1]))].slice(0, 60);
  const got = await Promise.all(srcs.map(s => fetchImage(unesc(s))));
  const images = [], map = new Map();
  srcs.forEach((s, i) => { if (got[i]) { const name = `images/i${i}.${got[i].ext}`; images.push({ name, ...got[i] }); map.set(s, name); } });
  for (const c of chapters) c.xhtml = c.xhtml.replace(/<img\b[^>]*>/g, tag => {
    const m = tag.match(/\bsrc="([^"]+)"/);
    if (!m || !map.has(m[1])) return '';
    const alt = (tag.match(/\balt="([^"]*)"/) || [])[1] || '';
    return `<img src="${map.get(m[1])}" alt="${alt}"/>`;
  });

  const id = 'urn:qne:' + crc32(Buffer.from(title + (a.url || ''))).toString(16) + '-' + Date.now().toString(36);
  const date = (a.published && !isNaN(Date.parse(a.published))) ? new Date(a.published) : null;
  const when = date ? date.toISOString().slice(0, 10) : '';
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const srcLine = [a.site, when].filter(Boolean).map(esc).join(' · ');
  const titlePage = `<div class="tp${book ? ' own' : ''}"><div class="tt">${esc(title)}</div>`
    + (author && author !== a.site ? `<div class="ta">${esc(author)}</div>` : '')
    + (srcLine ? `<div class="ts">${a.url && /^https?:/.test(a.url) ? `<a href="${esc(a.url)}">${srcLine}</a>` : srcLine}</div>` : '')
    + `</div>`;
  const page = (t, inner) => `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${lang}" xml:lang="${lang}">
<head><meta charset="utf-8"/><title>${esc(t)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>
${inner}
</body></html>`;
  const files = chapters.map((c, i) => ({
    href: `c${i}.xhtml`, title: c.title || (book ? `Part ${i + 1}` : title),
    data: page(c.title || title, (i === 0 ? titlePage : '') + (book && c.title ? `<h2${i ? ' class="ch"' : ''}>${esc(c.title)}</h2>` : '') + c.xhtml),
  }));
  const navList = book ? files.filter((f, i) => chapters[i].title) : files.slice(0, 1);

  const nav = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${lang}">
<head><meta charset="utf-8"/><title>${esc(title)}</title></head>
<body><nav epub:type="toc" id="toc"><ol>${navList.map(f => `<li><a href="${f.href}">${esc(f.title)}</a></li>`).join('')}</ol></nav></body></html>`;

  const ncx = `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<head><meta name="dtb:uid" content="${id}"/></head>
<docTitle><text>${esc(title)}</text></docTitle>
<navMap>${navList.map((f, i) => `<navPoint id="n${i + 1}" playOrder="${i + 1}"><navLabel><text>${esc(f.title)}</text></navLabel><content src="${f.href}"/></navPoint>`).join('\n')}</navMap>
</ncx>`;

  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="${lang}">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="uid">${id}</dc:identifier>
<dc:title>${esc(title)}</dc:title>
<dc:language>${lang}</dc:language>
${author ? `<dc:creator>${esc(author)}</dc:creator>` : ''}
${a.site ? `<dc:publisher>${esc(a.site)}</dc:publisher>` : ''}
${a.url && /^https?:/.test(a.url) ? `<dc:source>${esc(a.url)}</dc:source>` : ''}
<meta property="dcterms:modified">${now}</meta>
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
<item id="css" href="style.css" media-type="text/css"/>
${files.map((f, i) => `<item id="c${i}" href="${f.href}" media-type="application/xhtml+xml"/>`).join('\n')}
${images.map((im, i) => `<item id="img${i}" href="${im.name}" media-type="${im.type}"/>`).join('\n')}
</manifest>
<spine toc="ncx">${files.map((f, i) => `<itemref idref="c${i}"/>`).join('')}</spine>
</package>`;

  const buf = zip([
    { name: 'mimetype', data: 'application/epub+zip' },
    { name: 'META-INF/container.xml', data: CONTAINER },
    { name: 'OEBPS/content.opf', data: opf },
    { name: 'OEBPS/toc.ncx', data: ncx },
    { name: 'OEBPS/nav.xhtml', data: nav },
    { name: 'OEBPS/style.css', data: CSS },
    ...files.map(f => ({ name: 'OEBPS/' + f.href, data: f.data })),
    ...images.map(im => ({ name: 'OEBPS/' + im.name, data: im.buf })),
  ]);
  return { buf, filename: fileName(title, 'epub'), title, images: images.length };
}

const CONTAINER = `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;

const fileName = (title, ext) => (String(title).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90) || 'Article') + '.' + ext;

// ---------------------------------------------------------------- unzip
export function unzip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('That file is not a real EPUB.');
  const count = buf.readUInt16LE(e + 10);
  let p = buf.readUInt32LE(e + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('That EPUB is damaged.');
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const lo = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
    const raw = buf.subarray(start, start + csize);
    if (!name.endsWith('/')) out.push({ name, data: method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw) });
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

// An EPUB he already has: the publisher's words and look stay, only the line
// spacing goes (his page-turn rule), and links stop being blue.
export function restyleEpub(buf) {
  const files = unzip(buf).filter(f => f.name !== 'mimetype');
  let title = '';
  for (const f of files) {
    if (/\.css$/i.test(f.name)) {
      // Fixed sizes (pt, px) would ignore the bigger base: turned into relative ones.
      const css = f.data.toString('utf8').replace(/line-height\s*:[^;}]*;?/gi, '')
        .replace(/font-size\s*:\s*(\d*\.?\d+)\s*(pt|px)/gi, (m, n, u) => 'font-size:' + (+(n / (u.toLowerCase() === 'pt' ? 12 : 16)).toFixed(3)) + 'em');
      f.data = Buffer.from(css + '\n/* QNE: Kindle owns line spacing; a bigger base text */\nbody{font-size:1.25em}\na{color:inherit}\n');
    } else if (/\.(x?html?)$/i.test(f.name)) {
      f.data = Buffer.from(f.data.toString('utf8').replace(/(style="[^"]*?)line-height\s*:[^;"]*;?/gi, '$1'));
    } else if (/\.opf$/i.test(f.name) && !title) {
      const m = f.data.toString('utf8').match(/<dc:title[^>]*>([^<]+)</);
      if (m) title = unesc(m[1]).trim();
    }
  }
  return { buf: zip([{ name: 'mimetype', data: 'application/epub+zip' }, ...files]), title };
}

// Logs in to Gmail and stops there: proves the app password without mailing.
export async function checkKindle() {
  const s = readSettings();
  if (s.relay && s.secret) {
    try {
      const r = await fetch(s.relay, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ secret: s.secret, check: true }) });
      const d = await r.json().catch(() => null);
      return d && d.ok ? { ok: true, via: 'google' } : { ok: false, error: (d && d.error) || 'The Google script did not answer (' + r.status + ').' };
    } catch (e) { return { ok: false, error: String(e?.message || e).slice(0, 160) }; }
  }
  return { ok: false, need: 'setup' };
}

// Railway's plan blocks mail ports, so the mail goes out through a small Google
// Apps Script he deployed on his own account (kindle-relay.gs): HTTPS in, his
// Gmail out, and the script only ever writes to his Kindle address.
function mailer() {
  const s = readSettings();
  if (!s.relay || !s.secret) return null;
  return async (subject, text, attachment) => {
    let d = null;
    try {
      const r = await fetch(s.relay, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({
        secret: s.secret, subject: subject.slice(0, 120), body: text || ' ',
        filename: attachment.filename, mime: attachment.contentType, data: attachment.content.toString('base64') }) });
      d = await r.json().catch(() => null);
      if (!d) throw new Error('The Google script did not answer (' + r.status + ').');
    } catch (e) { throw new Error('The mail did not go: ' + String(e?.message || e).slice(0, 160)); }
    if (!d.ok) throw new Error('The mail did not go: ' + String(d.error || 'unknown').slice(0, 160));
    return d.to || s.to || 'your Kindle';
  };
}

// A file from his disk or the web: an EPUB is restyled, a PDF with no text (a
// scan) goes as it is — Kindle shows it page by page.
export async function sendFileToKindle(buf, kind, name) {
  const send = mailer();
  if (kind === 'epub') {
    const r = restyleEpub(buf);
    const title = r.title || String(name || 'Book').replace(/\.epub$/i, '');
    keepOnShelf(buf, unzip(buf), title); // the Mac's copy keeps the publisher's own file
    if (!send) return { sent: false, need: 'setup' };
    const to = await send(title, title, { filename: fileName(title, 'epub'), content: r.buf, contentType: 'application/epub+zip' });
    return { sent: true, to, title, kb: Math.round(r.buf.length / 1024) };
  }
  if (kind === 'pdf') {
    const title = String(name || 'Document').replace(/\.pdf$/i, '');
    if (!send) return { sent: false, need: 'setup' };
    const to = await send(title, title, { filename: fileName(title, 'pdf'), content: buf, contentType: 'application/pdf' });
    return { sent: true, to, title, kb: Math.round(buf.length / 1024) };
  }
  throw new Error('Only EPUB and PDF files.');
}

export async function sendArticleToKindle(article) {
  const epub = await buildEpub(article);
  keepOnShelf(epub.buf, unzip(epub.buf), epub.title);
  const send = mailer();
  if (!send) return { sent: false, need: 'setup', filename: epub.filename };
  const to = await send(epub.title, article.url || epub.title, { filename: epub.filename, content: epub.buf, contentType: 'application/epub+zip' });
  return { sent: true, to, title: epub.title, images: epub.images, kb: Math.round(epub.buf.length / 1024) };
}
