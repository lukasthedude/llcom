// The newest NextOS for BlackBerry, behind lukaslau.com/nos: whoever knows NOS_PASSWORD gets a
// page with a Download button (its link works for a day).
// The APK lives only in Postgres (never in git), in 1 MB pieces, so neither an upload nor a
// download holds the whole file (about 64 MB) in memory. An upload (UPLOAD_TOKEN) takes the
// place of the file that's there once it has arrived whole.
const http = require('http');
const crypto = require('crypto');
const { Pool } = require('pg');

const PORT = process.env.PORT || 10000;
const PASSWORD = process.env.NOS_PASSWORD || '';
const UPLOAD_TOKEN = process.env.UPLOAD_TOKEN || '';
const PAGE = 'https://lukaslau.com/nos/';
const MAX_UPLOAD = 100 * 1024 * 1024;
const PIECE = 1024 * 1024;
const LINK_MS = 24 * 3600 * 1000;

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });

async function init() {
  await pool.query(`CREATE TABLE IF NOT EXISTS release (
    id serial PRIMARY KEY, name text NOT NULL, version text NOT NULL, size int NOT NULL DEFAULT 0,
    ready boolean NOT NULL DEFAULT false)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS piece (
    release int NOT NULL, n int NOT NULL, data bytea NOT NULL, PRIMARY KEY (release, n))`);
}

function same(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y) && a.length > 0 && b.length > 0;
}

// typed on a phone: capitals and spaces don't matter
const plain = (s) => s.toLowerCase().replace(/[\s-]+/g, '');

const sign = (exp) => crypto.createHmac('sha256', UPLOAD_TOKEN).update('get ' + exp).digest('hex').slice(0, 32);

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function page(res, status, title, html) {
  const body = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="robots" content="noindex">' +
    '<title>' + esc(title) + '</title>' +
    '<style>body{background:#000;color:#fff;font-family:sans-serif;font-size:18px;' +
    'margin:0;padding:32px 20px;line-height:1.4}h1{font-size:28px;margin:0 0 8px}p{color:#999;margin:0 0 24px}' +
    'a{color:#fff}a.go{display:inline-block;background:#fff;color:#000;text-decoration:none;padding:14px 28px;font-weight:bold}' +
    'ol{padding-left:22px;margin:28px 0 0}li{margin:0 0 12px}</style></head><body>' +
    '<h1>' + esc(title) + '</h1>' + html + '</body></html>';
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const again = '<p><a href="' + PAGE + '">Try again</a></p>';

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error('too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function newest() {
  const r = await pool.query('SELECT id, name, version, size FROM release WHERE ready ORDER BY id DESC LIMIT 1');
  return r.rows[0] || null;
}

// The password, then the page with the Download button.
async function open(req, res) {
  const form = new URLSearchParams((await readBody(req, 4096)).toString('utf8'));
  if (!same(plain(form.get('password') || ''), plain(PASSWORD))) {
    await new Promise((r) => setTimeout(r, 1000)); // slow down guessing
    return page(res, 403, 'Wrong password', '<p>That password is not right.</p>' + again);
  }
  const f = await newest();
  if (!f) return page(res, 404, 'Nothing here yet', '<p>No version is up right now.</p>' + again);
  const exp = Date.now() + LINK_MS;
  const link = '/get/' + exp + '.' + sign(exp) + '/' + encodeURIComponent(f.name);
  page(res, 200, 'NextOS ' + f.version, '<p>The latest version for BlackBerry, ' + Math.round(f.size / 1e6) + ' MB.</p>' +
    '<a class="go" href="' + link + '">Download</a>' +
    '<ol><li>When it has downloaded, open the file and tap Install.</li>' +
    '<li>On your iPhone or Mac, open NextOS: Settings, Devices, Add a Device, BlackBerry.</li>' +
    '<li>Open NextOS on this phone, tap Scan Code and point it at the code.</li></ol>');
}

// The file itself, whole or from a point on (a phone that lost the connection goes on from there).
async function get(req, res, token) {
  const [exp, sig] = token.split('.');
  if (!UPLOAD_TOKEN || !same(sig || '', sign(exp)) || !(Number(exp) > Date.now())) {
    return page(res, 403, 'This link has run out', '<p>Enter the password again for a new one.</p>' + again);
  }
  const f = await newest();
  if (!f) return page(res, 404, 'Nothing here yet', '<p>No version is up right now.</p>' + again);
  let from = 0, to = f.size - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    if (m[1]) { from = Number(m[1]); if (m[2]) to = Math.min(to, Number(m[2])); }
    else from = Math.max(0, f.size - Number(m[2]));
    if (from > to) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + f.size });
      return res.end();
    }
    status = 206;
  }
  res.writeHead(status, {
    'Content-Type': 'application/vnd.android.package-archive',
    'Content-Disposition': 'attachment; filename="' + f.name + '"',
    'Content-Length': to - from + 1,
    'Accept-Ranges': 'bytes',
    'ETag': '"' + f.id + '-' + f.size + '"',
    ...(status === 206 ? { 'Content-Range': 'bytes ' + from + '-' + to + '/' + f.size } : {}),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') return res.end();
  for (let n = Math.floor(from / PIECE); n * PIECE <= to; n++) {
    if (res.destroyed) return;
    const r = await pool.query('SELECT data FROM piece WHERE release = $1 AND n = $2', [f.id, n]);
    if (!r.rows[0]) return res.destroy(); // replaced meanwhile: cut off rather than a mixed file
    const start = n * PIECE;
    const part = r.rows[0].data.subarray(Math.max(0, from - start), Math.min(PIECE, to - start + 1));
    if (!res.write(part)) {
      await new Promise((ok) => {
        const go = () => { res.off('drain', go); res.off('close', go); ok(); };
        res.on('drain', go);
        res.on('close', go);
      });
    }
  }
  res.end();
}

async function upload(req, res, url) {
  if (!UPLOAD_TOKEN || !same(req.headers['x-upload-token'] || '', UPLOAD_TOKEN)) {
    return page(res, 403, 'No', '<p>Not allowed.</p>');
  }
  const name = (url.searchParams.get('name') || 'app.apk').replace(/[^\w.-]/g, '_');
  const version = (url.searchParams.get('version') || '').replace(/[^\w. -]/g, '');
  const id = (await pool.query('INSERT INTO release (name, version) VALUES ($1, $2) RETURNING id', [name, version])).rows[0].id;
  const hash = crypto.createHash('sha256');
  let size = 0, n = 0, have = 0, parts = [];
  const flush = async () => {
    const data = Buffer.concat(parts, have);
    parts = []; have = 0;
    await pool.query('INSERT INTO piece (release, n, data) VALUES ($1, $2, $3)', [id, n++, data]);
  };
  try {
    for await (const c of req) {
      size += c.length;
      if (size > MAX_UPLOAD) throw new Error('too large');
      hash.update(c);
      for (let at = 0; at < c.length;) {
        const take = Math.min(PIECE - have, c.length - at);
        parts.push(c.subarray(at, at + take));
        have += take; at += take;
        if (have === PIECE) await flush();
      }
    }
    if (have) await flush();
    const sha = hash.digest('hex');
    if (!size || sha !== url.searchParams.get('sha256')) throw new Error('not whole');
    await pool.query('UPDATE release SET size = $2, ready = true WHERE id = $1', [id, size]);
    await pool.query('DELETE FROM piece WHERE release <> $1', [id]);
    await pool.query('DELETE FROM release WHERE id <> $1', [id]);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('stored ' + name + ' ' + size + ' bytes ' + sha + '\n');
  } catch (e) {
    await pool.query('DELETE FROM piece WHERE release = $1', [id]).catch(() => {});
    await pool.query('DELETE FROM release WHERE id = $1', [id]).catch(() => {});
    if (e.message !== 'too large' && e.message !== 'not whole') throw e;
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end(e.message + '\n');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const g = /^\/get\/([\w.]+)\//.exec(url.pathname);
    if (g && (req.method === 'GET' || req.method === 'HEAD')) return await get(req, res, g[1]);
    if (url.pathname === '/nos' && req.method === 'POST') return await open(req, res);
    if (url.pathname === '/upload' && req.method === 'PUT') return await upload(req, res, url);
    if (url.pathname === '/ping') {
      // Lets the page wake this service while the password is typed.
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
    res.writeHead(302, { Location: PAGE });
    res.end();
  } catch (e) {
    console.error(e);
    if (!res.headersSent) page(res, 500, 'Error', '<p>Something went wrong.</p>' + again);
    else res.destroy();
  }
});

init().then(() => server.listen(PORT, () => console.log('listening on ' + PORT)))
  .catch((e) => { console.error(e); process.exit(1); });
