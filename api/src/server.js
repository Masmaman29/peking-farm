import Fastify from 'fastify';
import { sensorRupiah } from './sensor.js';
const FIN_ROLES = new Set(['OWNER', 'ADMIN']);
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fstatic from '@fastify/static';
import path from 'node:path';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import argon2 from 'argon2';
import crypto from 'node:crypto';
import { pool, one, q, rows, tx, audit, ensureAppRole } from './db.js';
import { buildBootstrap } from './bootstrap.js';
import { runAction, publicOrder, ActionError } from './actions.js';
import { mulaiPengirimWA, waAktif } from './notify-wa.js';
import { seedIfEmpty } from './seed.js';
import { migrate } from './migrate.js';
import { pasangRingkasanHq, RUTE_HQ } from './ringkasan-hq.js';
import { pasangPapan, RUTE_PAPAN } from './papan.js';
import { pasangJatah, RUTE_JATAH } from './jatah.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'info' }, trustProxy: true, bodyLimit: 15 * 1024 * 1024 });
// Sesi 30 hari dan diperpanjang tiap kali dipakai, supaya tidak perlu login ulang
// setiap hari. Turunkan lewat env SESSION_DAYS kalau perangkat dipakai bergantian.
const SESSION_DAYS = Math.max(0.02, +(process.env.SESSION_DAYS || 30));
const secure = (process.env.PUBLIC_URL || '').startsWith('https');
const COOKIE = () => ({ path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: Math.round(SESSION_DAYS * 86400) });

await app.register(cookie, { secret: process.env.SESSION_SECRET || 'dev-secret' });
await app.register(multipart, { limits: { fileSize: 12 * 1024 * 1024, files: 1 } });
await app.register(rateLimit, {
  global: false,
  // Pesan penolakan dalam bahasa Indonesia, lengkap dengan sisa waktunya.
  errorResponseBuilder: (req, ctx) => ({
    code: 'TERLALU_SERING',
    message: `Terlalu banyak percobaan. Coba lagi ${Math.max(1, Math.ceil((ctx.ttl || 0) / 60000))} menit lagi.`,
  }),
});

/* ---------- pembatas login ----------
   Dihitung per nomor HP dan hanya untuk password yang SALAH, bukan per koneksi
   internet. Di kandang semua orang memakai WiFi yang sama; kalau dihitung per
   koneksi, satu orang salah ketik bisa memblokir semua yang lain. Hitungan
   dihapus begitu passwordnya benar, jadi orang yang tahu passwordnya tidak
   pernah terblokir. */
const LOGIN_MAKS = 20, LOGIN_JENDELA = 15 * 60 * 1000;
const gagalLogin = new Map();
function sisaBlokir(kunci) {
  const r = gagalLogin.get(kunci);
  if (!r) return 0;
  if (Date.now() - r.mulai > LOGIN_JENDELA) { gagalLogin.delete(kunci); return 0; }
  return r.n >= LOGIN_MAKS ? LOGIN_JENDELA - (Date.now() - r.mulai) : 0;
}
function catatGagal(kunci) {
  const r = gagalLogin.get(kunci);
  if (!r || Date.now() - r.mulai > LOGIN_JENDELA) gagalLogin.set(kunci, { n: 1, mulai: Date.now() });
  else r.n++;
  if (gagalLogin.size > 500) for (const [k, v] of gagalLogin) if (Date.now() - v.mulai > LOGIN_JENDELA) gagalLogin.delete(k);
}
/* ---------- berkas dikecilkan sebelum dikirim ----------
   Sinyal di kandang sering lemah. Teks (HTML, JS, JSON) dikirim dalam bentuk
   gzip supaya yang diunduh HP turun jauh. Gambar dan berkas lain dilewati
   karena sudah padat. */
const BISA_GZIP = /^(?:text\/|application\/(?:javascript|json|manifest\+json|xml)|image\/svg)/i;
app.addHook('onSend', (req, reply, payload, done) => {
  try {
    if (req.method === 'HEAD' || reply.statusCode === 204 || reply.statusCode === 304) return done(null, payload);
    if (reply.getHeader('content-encoding')) return done(null, payload);
    if (!/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) return done(null, payload);
    if (!BISA_GZIP.test(String(reply.getHeader('content-type') || ''))) return done(null, payload);
    reply.header('vary', 'accept-encoding');
    if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
      const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
      if (buf.length < 1024) return done(null, payload);
      const out = zlib.gzipSync(buf, { level: 6 });
      reply.header('content-encoding', 'gzip');
      reply.removeHeader('content-length');
      return done(null, out);
    }
    if (payload && typeof payload.pipe === 'function') {
      const len = +reply.getHeader('content-length') || 0;
      if (len && len < 1024) return done(null, payload);
      reply.header('content-encoding', 'gzip');
      reply.removeHeader('content-length');
      return done(null, payload.pipe(zlib.createGzip({ level: 6 })));
    }
  } catch (e) { req.log.warn('gzip: ' + e.message); }
  done(null, payload);
});

/* ---------- berkas disimpan di HP ----------
   Berkas aplikasi (js, gambar, font) boleh disimpan lama di HP supaya buka
   kedua dan seterusnya tidak mengunduh ulang. Supaya versi baru tetap langsung
   terpakai, alamatnya diberi tanda versi: index.html ditulis ulang di sini
   dengan ?v=<versi>, sedangkan index.html sendiri selalu diperiksa ke server. */
const WEB = path.join(__dirname, '../../web');
const VERSI = (() => {
  try { const v = JSON.parse(fs.readFileSync(path.join(WEB, 'versi.json'), 'utf8')).commit; if (v) return String(v); } catch {}
  try { return Math.round(fs.statSync(path.join(WEB, 'pages.js')).mtimeMs).toString(36); } catch {}
  return String(Date.now());
})();
/* Kapan versi ini dipasang. Ditampilkan di layar bersama VERSI supaya pemilik
   bisa melihat sendiri apakah yang sedang dibukanya sudah versi terbaru —
   tanpa ini, satu-satunya cara tahu adalah menebak, dan perubahan yang sudah
   dipush terlihat seperti tidak dikerjakan sampai build-nya selesai. */
const VERSI_WAKTU = (() => {
  try { const v = JSON.parse(fs.readFileSync(path.join(WEB, 'versi.json'), 'utf8')).dipasang; if (v) return String(v); } catch {}
  return null;
})();
let indexCache = null;
function halamanIndex() {
  if (indexCache) return indexCache;
  const h = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8')
    .replace(/(src|href)="(\/[^"?]+\.(?:js|css|png|svg|json))"/g, (m, a, u) => `${a}="${u}?v=${VERSI}"`);
  indexCache = h;
  return h;
}
const kirimIndex = async (req, reply) => reply.header('cache-control', 'no-cache').type('text/html; charset=utf-8').send(halamanIndex());
app.get('/', kirimIndex);
app.get('/index.html', kirimIndex);

await app.register(fstatic, { root: process.env.UPLOAD_DIR || path.join(__dirname, '../../data/uploads'), prefix: '/uploads/', decorateReply: false, maxAge: 2592000000 });
await app.register(fstatic, {
  root: WEB, prefix: '/', decorateReply: true,
  setHeaders(res, p) {
    res.setHeader('cache-control', /versi\.json$|index\.html$/.test(p) ? 'no-cache' : 'public, max-age=31536000, immutable');
  },
});

/* ---------- auth ---------- */
async function currentUser(req) {
  const sid = req.cookies.pf_session;
  if (!sid) return null;
  const s = await one(`SELECT u.id,u.name,u.role,u.barn_id,u.is_active FROM session s JOIN app_user u ON u.id=s.user_id WHERE s.id=$1 AND s.expires_at>now()`, [sid]).catch(() => null);
  if (!s || !s.is_active) return null;
  q(`UPDATE session SET last_seen=now(), expires_at = now() + interval '${SESSION_DAYS} day' WHERE id=$1`, [sid]).catch(() => {});
  return s;
}
app.decorateRequest('user', null);
app.addHook('preHandler', async (req, reply) => {
  if (!req.url.startsWith('/api/')) return;
  if (req.url.startsWith('/api/v1/public') || req.url.startsWith('/api/v1/auth/login') || req.url.startsWith('/api/v1/health')) return;
  // Ringkasan untuk HQ memeriksa tanda tangan server HQ, bukan sesi login.
  if (req.routeOptions?.url === RUTE_HQ) return;
  // Laporan papan dan jatah pakan untuk Telegram memeriksa kuncinya sendiri.
  if ([RUTE_PAPAN, RUTE_JATAH].includes(req.routeOptions?.url)) return;
  req.user = await currentUser(req);
  if (!req.user) return reply.code(401).send({ code: 'UNAUTHENTICATED', message: 'Silakan login.' });
  reply.setCookie('pf_session', req.cookies.pf_session, COOKIE());
});
app.setErrorHandler((err, req, reply) => {
  if (err instanceof ActionError) return reply.code(err.status).send({ code: err.status === 403 ? 'FORBIDDEN' : 'BAD_REQUEST', message: err.message });
  if (err.name === 'ZodError') return reply.code(400).send({ code: 'VALIDATION', message: err.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
  if (err.code && /^(23|P0|42)/.test(err.code)) return reply.code(400).send({ code: 'DB_RULE', message: err.message.replace(/^.*?:\s*/, '') });
  req.log.error(err);
  return reply.code(err.statusCode || 500).send({ code: 'INTERNAL', message: err.statusCode ? err.message : 'Terjadi kesalahan pada server.' });
});

app.get('/api/v1/health', async () => ({ ok: true, db: !!(await one('SELECT 1 x')), versi: VERSI, dipasang: VERSI_WAKTU }));

// Batas per koneksi dipasang longgar: hanya untuk menahan mesin penebak yang
// mencoba ribuan kali, bukan untuk membatasi orang di kandang.
app.post('/api/v1/auth/login', { config: { rateLimit: { max: 300, timeWindow: '15 minutes' } } }, async (req, reply) => {
  const { phone, password } = req.body || {};
  const akun = String(phone || '').trim().toLowerCase();
  const sisa = sisaBlokir(akun);
  if (sisa > 0) return reply.code(429).send({ code: 'TERLALU_SERING', message: `Password salah ${LOGIN_MAKS} kali. Coba lagi ${Math.ceil(sisa / 60000)} menit lagi, atau minta tautan ganti password.` });
  const u = await one('SELECT * FROM app_user WHERE (phone=$1 OR lower(name)=lower($1)) AND is_active', [String(phone || '').trim()]);
  const ok = u && u.password_hash && await argon2.verify(u.password_hash, String(password || ''));
  if (!ok) {
    catatGagal(akun);
    await tx(null, c => audit(c, u?.id || null, 'LOGIN', 'session', `Login gagal untuk "${phone}"`, null, null, null, req));
    return reply.code(401).send({ code: 'BAD_CREDENTIALS', message: 'Nomor/nama atau password salah.' });
  }
  gagalLogin.delete(akun);
  const s = await one(`INSERT INTO session(user_id,expires_at,ip,user_agent) VALUES ($1, now() + interval '${SESSION_DAYS} day', $2, $3) RETURNING id`, [u.id, req.ip, req.headers['user-agent'] || null]);
  await q('UPDATE app_user SET last_login_at=now(), failed_logins=0 WHERE id=$1', [u.id]);
  await tx(null, c => audit(c, u.id, 'LOGIN', 'session', `Login sebagai ${u.role}`, s.id, null, null, req));
  reply.setCookie('pf_session', s.id, COOKIE());
  return { id: u.id, name: u.name, role: u.role };
});
app.post('/api/v1/auth/logout', async (req, reply) => {
  await q('DELETE FROM session WHERE id=$1', [req.cookies.pf_session]);
  await tx(null, c => audit(c, req.user.id, 'LOGOUT', 'session', 'Logout', null, null, null, req));
  reply.clearCookie('pf_session', { path: '/' });
  return { ok: true };
});
app.get('/api/v1/auth/me', async req => req.user);

/* ---------- ringkasan baca-saja untuk HQ ---------- */
pasangRingkasanHq(app);

/* ---------- laporan papan kandang dari Telegram ---------- */
pasangPapan(app);
pasangJatah(app);

/* ---------- data ---------- */
app.get('/api/v1/bootstrap', async req => ({ ...(await buildBootstrap(req.user, req.query?.batch)), versi: VERSI, versiDipasang: VERSI_WAKTU }));
// Notifikasi juga membawa nominal di dalam kalimat (body). Untuk peran
// non-keuangan nominalnya disensor di server, bukan disembunyikan di layar.
app.get('/api/v1/notifications', async req => {
  const r = await rows('SELECT * FROM notification WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50', [req.user.id]);
  if (FIN_ROLES.has(req.user.role)) return r;
  return r.map(n => ({ ...n, title: sensorRupiah(n.title), body: sensorRupiah(n.body) }));
});
app.post('/api/v1/notifications/read', async req => { await q('UPDATE notification SET read_at=now() WHERE user_id=$1 AND read_at IS NULL', [req.user.id]); return { ok: true }; });
app.get('/api/v1/audit/verify', async (req, reply) => {
  if (!['OWNER', 'MANAGER'].includes(req.user.role)) return reply.code(403).send({ code: 'FORBIDDEN', message: 'Hanya Owner/Manager.' });
  const r = await one('SELECT fn_audit_verify_chain() b');
  return { intact: r.b === null, firstBrokenId: r.b };
});

/* ---------- aksi (JSON atau multipart dengan field payload + photo) ---------- */
app.post('/api/v1/actions/:type', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
  let payload = {}, file = null, fotoSource = null;
  if (req.isMultipart()) {
    for await (const part of req.parts()) {
      if (part.type === 'file') { if (part.filename) { const buf = await part.toBuffer(); file = { filename: part.filename, mimetype: part.mimetype, toBuffer: async () => buf }; } }
      else if (part.fieldname === 'payload') payload = JSON.parse(part.value);
      else if (part.fieldname === 'foto_source') fotoSource = part.value;
      else payload[part.fieldname] = part.value;
    }
    if (file) file.source = fotoSource === 'kamera' ? 'kamera' : 'galeri';
  } else payload = req.body || {};
  const result = await runAction(req.params.type, payload, req.user, file, req);
  return { ok: true, result };
});

/* ---------- publik (website) ---------- */
app.get('/api/v1/public/products', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async () => {
  const list = await rows('SELECT * FROM v_product_public ORDER BY type');
  return list.map(p => { const s = Number(p.available_stock || 0); return { id: p.id, name: p.name, type: p.type, desc: p.description, pricePerKg: +p.price_per_kg, minOrder: p.min_order, avgWeightKg: +p.avg_weight_kg, availableStock: s, harvestDate: p.harvest_date, status: s <= 0 ? 'HABIS' : p.type === 'LIVE' ? 'PRE-ORDER' : s <= p.min_order * 2 ? 'STOK TERBATAS' : 'TERSEDIA' }; });
});
app.get('/api/v1/public/farm', async () => {
  const c = await one(`SELECT c.code, c.dod_qty, c.dod_date, c.target_days, c.dod_date + c.target_days AS harvest, p.population, w.avg_kg, p.deaths::float/c.dod_qty*100 mort FROM cycle c JOIN v_population_cycle p ON p.cycle_id=c.id LEFT JOIN v_weight_latest w ON w.cycle_id=c.id WHERE c.status='ACTIVE' LIMIT 1`);
  const f = await one('SELECT name, location FROM farm ORDER BY created_at LIMIT 1');
  const cfg = await rows(`SELECT key, value FROM master_config WHERE key IN ('kontak_whatsapp','kontak_email','kontak_alamat','kontak_jam')`);
  const g = k => { const v = cfg.find(x => x.key === k)?.value; return typeof v === 'string' && v.trim() ? v.trim() : null; };
  return {
    name: f?.name || null,
    location: g('kontak_alamat') || f?.location || null,
    whatsapp: g('kontak_whatsapp'),
    email: g('kontak_email'),
    jam: g('kontak_jam'),
    ...(c ? {
      cycle: c.code, harvestDate: c.harvest, dodQty: c.dod_qty, dodDate: c.dod_date, targetDays: c.target_days,
      population: c.population, avgWeightKg: c.avg_kg ? +c.avg_kg : null, mortalityPct: +(+c.mort).toFixed(1),
    } : {}),
  };
});
/* ---------- pemulihan password lewat tautan sekali pakai ---------- */
const resetHash = t => crypto.createHash('sha256').update(String(t || '').trim().toUpperCase()).digest('hex');
async function resetLookup(token) {
  return one(`SELECT r.id, u.id user_id, u.name FROM password_reset r JOIN app_user u ON u.id=r.user_id
               WHERE r.token_hash=$1 AND r.used_at IS NULL AND r.expires_at>now()
                 AND u.is_active AND u.archived_at IS NULL`, [resetHash(token)]);
}
app.get('/api/v1/public/reset/:token', { config: { rateLimit: { max: 20, timeWindow: '15 minutes' } } }, async req => {
  const r = await resetLookup(req.params.token);
  return r ? { valid: true, name: r.name } : { valid: false };
});
app.post('/api/v1/public/reset/:token', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (req, reply) => {
  const r = await resetLookup(req.params.token);
  if (!r) return reply.code(400).send({ code: 'RESET_INVALID', message: 'Tautan sudah dipakai atau kedaluwarsa. Buat tautan baru dari konsol server.' });
  const pw = String((req.body || {}).password || '');
  if (pw.length < 8) return reply.code(400).send({ code: 'VALIDATION', message: 'Password minimal 8 karakter.' });
  const hash = await argon2.hash(pw, { type: argon2.argon2id });
  await tx(null, async c => {
    await c.query('UPDATE password_reset SET used_at=now() WHERE id=$1', [r.id]);
    await c.query('UPDATE app_user SET password_hash=$1, password_changed_at=now(), failed_logins=0, locked_until=NULL, updated_at=now() WHERE id=$2', [hash, r.user_id]);
    await c.query('DELETE FROM session WHERE user_id=$1', [r.user_id]);
    await audit(c, r.user_id, 'UPDATE', 'app_user', `Password ${r.name} diatur ulang lewat tautan pemulihan dari konsol server`, r.user_id, null, null, req);
  });
  return { ok: true, name: r.name };
});

/* ---------- setup awal: hanya hidup selama belum ada satu pun pengguna ---------- */
async function setupNeeded() { return +(await one('SELECT count(*) n FROM app_user')).n === 0; }
app.get('/api/v1/public/setup', async () => ({ needed: await setupNeeded() }));
app.post('/api/v1/public/setup', { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } }, async (req, reply) => {
  if (!(await setupNeeded())) return reply.code(409).send({ code: 'ALREADY_SETUP', message: 'Sistem sudah punya pengguna. Silakan login.' });
  const { farmName, location, name, phone, email, password } = req.body || {};
  if (!name || String(name).trim().length < 2) return reply.code(400).send({ code: 'VALIDATION', message: 'Nama minimal 2 karakter.' });
  if (!phone || String(phone).trim().length < 6) return reply.code(400).send({ code: 'VALIDATION', message: 'Nomor HP tidak valid.' });
  if (!password || String(password).length < 8) return reply.code(400).send({ code: 'VALIDATION', message: 'Password minimal 8 karakter.' });
  const hash = await argon2.hash(String(password), { type: argon2.argon2id });
  const out = await tx(null, async c => {
    if (+(await c.query('SELECT count(*) n FROM app_user')).rows[0].n !== 0) throw new Error('race');
    let farm = (await c.query('SELECT id FROM farm LIMIT 1')).rows[0];
    if (!farm) farm = (await c.query(`INSERT INTO farm(name,location) VALUES (COALESCE(NULLIF($1,''),'AR-FARM'), NULLIF($2,'')) RETURNING id`,
      [String(farmName || '').trim(), String(location || '').trim()])).rows[0];
    const u = (await c.query(`INSERT INTO app_user(farm_id,name,phone,email,role,password_hash,password_changed_at)
      VALUES ($1,$2,$3,NULLIF($4,''),'OWNER',$5,now()) RETURNING id,name,role`,
      [farm.id, String(name).trim(), String(phone).trim(), String(email || '').trim(), hash])).rows[0];
    await audit(c, u.id, 'CREATE', 'app_user', `Setup awal \u2014 akun Owner pertama (${u.name}) dibuat`, u.id, null, { role: 'OWNER' });
    return u;
  });
  return { ok: true, result: { id: out.id, name: out.name } };
});
app.post('/api/v1/public/orders', { config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } }, async req => ({ ok: true, result: await publicOrder(req.body || {}, req) }));

/* ---------- SPA fallback ---------- */
app.setNotFoundHandler((req, reply) => { if (req.url.startsWith('/api/')) return reply.code(404).send({ code: 'NOT_FOUND', message: 'Endpoint tidak ada.' }); return kirimIndex(req, reply); });

/* ---------- cron ringan: auto-lock tiap jam, bersih sesi ---------- */
setInterval(() => { q('SELECT fn_auto_lock()').catch(() => {}); q('DELETE FROM session WHERE expires_at < now()').catch(() => {}); }, 3600 * 1000);

/* Migrasi WAJIB berhasil sebelum aplikasi melayani permintaan.
   Sebelumnya errornya ditelan (.catch(log.error)) dan aplikasi tetap jalan.
   Akibatnya aplikasi bisa melayani permintaan dengan schema SEPARUH — sebagian
   penjaga aktif, sebagian tidak — dan tidak ada yang memberi tahu. Keadaan ini
   terjadi di lingkungan lokal pada 24 Nov 2026: fn_hari_mundur tidak ada dan
   trg_backdate_guard tidak terpasang, sementara aplikasi berjalan normal.
   Lebih baik aplikasi berhenti dan terlihat mati daripada jalan dengan aturan
   keuangan yang separuh. Ini setara dengan ON_ERROR_STOP=1. */
try {
  await migrate(app.log);
} catch (e) {
  app.log.fatal(`MIGRASI DATABASE GAGAL — aplikasi tidak dijalankan: ${e.message}`);
  app.log.fatal('Schema database mungkin separuh diterapkan. Periksa db/*.sql ' +
                'dan tabel schema_migration sebelum menjalankan ulang. ' +
                'Jangan biarkan aplikasi melayani permintaan dengan schema separuh.');
  process.exit(1);
}
await ensureAppRole().catch(e => app.log.warn('ensureAppRole: ' + e.message));
if (process.env.SEED_DEMO === 'true') await seedIfEmpty(app.log);
mulaiPengirimWA(app.log);
app.listen({ port: +(process.env.PORT || 3000), host: '0.0.0.0' });
