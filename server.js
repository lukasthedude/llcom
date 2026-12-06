// One-time, password-protected APK download behind lukaslau.com/nos.
// The APK lives only in Postgres (never in git). It is uploaded once with
// UPLOAD_TOKEN, handed out once to whoever knows NOS_PASSWORD, then deleted.
const http = require('http');
const crypto = require('crypto');
const { Pool } = require('pg');

const PORT = process.env.PORT || 10000;
const PASSWORD = process.env.NOS_PASSWORD || '';
const UPLOAD_TOKEN = process.env.UPLOAD_TOKEN || '';
const PAGE = 'https://lukaslau.com/nos/';
const MAX_UPLOAD = 50 * 1024 * 1024;

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function init() {
  await pool.query(`CREATE TABLE IF NOT EXISTS files (
    id int PRIMARY KEY, name text NOT NULL, data bytea NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS meta (k text PRIMARY KEY, v text)`);
}

function same(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y) && a.length > 0 && b.length > 0;
}

function page(res, status, title, text, form) {
  const body = '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="robots" content="noindex">' +
    '<title>' + title + '</title>' +
    '<style>body{background:#000;color:#fff;font-family:sans-serif;font-size:18px;' +
    'margin:0;padding:32px 20px;line-height:1.4}a{color:#fff}</style></head><body>' +
    '<h1 style="font-size:28px;margin:0 0 16px">' + title + '</h1><p>' + text + '</p>' +
    (form ? '<p><a href="' + PAGE + '">Try again</a></p>' : '') +
    '</body></html>';
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function download(req, res) {
  const form = new URLSearchParams((await readBody(req, 4096)).toString('utf8'));
  if (!same(form.get('password') || '', PASSWORD)) {
    await new Promise((r) => setTimeout(r, 1000)); // slow down guessing
    return page(res, 403, 'Wrong password', 'That password is not right.', true);
  }
  const client = await pool.connect();
  let done = false;
  const finish = async (ok) => {
    if (done) return;
    done = true;
    try { await client.query(ok ? 'COMMIT' : 'ROLLBACK'); } catch (e) { console.error(e); }
    client.release();
    if (ok) console.log('APK downloaded and deleted');
  };
  try {
    await client.query('BEGIN');
    // Row lock: a second request waits here and then finds nothing.
    const r = await client.query('DELETE FROM files WHERE id = 1 RETURNING name, data');
    if (r.rowCount === 0) {
      await finish(false);
      return page(res, 410, 'Gone', 'This download has already been used.', false);
    }
    const { name, data } = r.rows[0];
    res.on('finish', () => finish(true));   // whole file handed off: delete for good
    res.on('close', () => finish(false));   // cut off before the end: keep it
    res.writeHead(200, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Disposition': 'attachment; filename="' + name + '"',
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  } catch (e) {
    await finish(false);
    throw e;
  }
}

async function upload(req, res, url) {
  if (!UPLOAD_TOKEN || !same(req.headers['x-upload-token'] || '', UPLOAD_TOKEN)) {
    return page(res, 403, 'No', 'Not allowed.', false);
  }
  // Uploads close for good after the real file (?final=1); a test file may come first.
  const used = await pool.query("SELECT 1 FROM meta WHERE k = 'uploaded'");
  if (used.rowCount) return page(res, 409, 'Already uploaded', 'Uploads are closed.', false);
  const held = await pool.query('SELECT 1 FROM files WHERE id = 1');
  if (held.rowCount) return page(res, 409, 'Busy', 'A file is already waiting.', false);
  const data = await readBody(req, MAX_UPLOAD);
  const name = (url.searchParams.get('name') || 'app.apk').replace(/[^\w.-]/g, '_');
  await pool.query('INSERT INTO files (id, name, data) VALUES (1, $1, $2)', [name, data]);
  if (url.searchParams.get('final') === '1') {
    await pool.query("INSERT INTO meta (k, v) VALUES ('uploaded', now()::text)");
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('stored ' + data.length + ' bytes\n');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/nos' && req.method === 'POST') return await download(req, res);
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
    if (!res.headersSent) page(res, 500, 'Error', 'Something went wrong. Try again.', true);
    else res.destroy();
  }
});

init().then(() => server.listen(PORT, () => console.log('listening on ' + PORT)))
  .catch((e) => { console.error(e); process.exit(1); });
