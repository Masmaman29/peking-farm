/**
 * Semua mutasi lewat satu pintu: act(type, payload, user, file).
 * Setiap aksi: cek role → validasi zod → tulis tabel → audit_log, dalam SATU transaksi DB.
 * UI tidak pernah dipercaya; hidden button bukan security.
 */
import { z } from 'zod';
import { waktuFoto, hariIniDiFarm } from './exif.js';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import argon2 from 'argon2';
import { tx, audit, config } from './db.js';

/* Versi rumus yang dipakai saat memotret HPP penutupan batch. Disimpan di tiap
   potret supaya angka lama tetap bisa dijelaskan kalau rumusnya berubah nanti.
   018 = biaya pakan dinilai menurut harga pada tanggal pemakaian. */
const FORMULA_HPP = '018-harga-pakan-saat-pakai';

/* Jatah pakan: 5 angka gram/ekor/hari untuk rentang umur tetap. */
const RENTANG_UMUR = [[1, 7], [8, 14], [15, 21], [22, 28], [29, 999]];
const skemaJatah = z.array(z.number().nonnegative().max(1000)).length(5, 'Jatah pakan harus 5 angka (satu per rentang umur).');
const jadiPlan = g => RENTANG_UMUR.map(([a, b], i) => [a, b, g[i]]);

class ActionError extends Error { constructor(msg, code = 400) { super(msg); this.status = code; } }
const deny = (msg = 'Role Anda tidak memiliki izin untuk aksi ini.') => { throw new ActionError(msg, 403); };
const need = (user, roles) => { if (!roles.includes(user.role)) deny(); };
const uuid = z.string().uuid();
const rp = n => 'Rp ' + Math.round(n).toLocaleString('id-ID');

async function barnId(c, code, user) {
  const r = await c.query('SELECT id FROM barn WHERE code=$1', [code]);
  if (!r.rows.length) throw new ActionError('Kandang tidak dikenal.');
  if (user.role === 'ANAK_KANDANG' && r.rows[0].id !== user.barn_id) deny('Anda hanya boleh input untuk kandang Anda sendiri.');
  return r.rows[0].id;
}
async function activeCycle(c) {
  const r = await c.query(`SELECT * FROM cycle WHERE status='ACTIVE' ORDER BY dod_date DESC LIMIT 1`);
  if (!r.rows.length) throw new ActionError('Tidak ada siklus aktif.');
  return r.rows[0];
}

/* Batch yang sedang mengisi SATU kandang.
 * Ini inti dukungan banyak batch: input harian mengikuti kandangnya, bukan
 * siklus yang paling baru dibuat. Tanpa ini, pakan untuk batch umur 20 hari
 * akan tercatat di batch yang baru masuk kemarin. */
async function cycleOfBarn(c, barnUuid, barnLabel) {
  const r = await c.query(
    `SELECT cy.* FROM cycle cy
       JOIN v_population v ON v.cycle_id = cy.id AND v.barn_id = $1
      WHERE cy.status='ACTIVE' AND v.population > 0
      ORDER BY cy.dod_date LIMIT 1`, [barnUuid]);
  if (!r.rows.length) {
    const nm = barnLabel || (await c.query('SELECT name FROM barn WHERE id=$1', [barnUuid])).rows[0]?.name || 'itu';
    throw new ActionError(`Tidak ada ternak di ${nm}. Mulai batch baru dulu di kandang itu, atau pilih kandang lain.`);
  }
  return r.rows[0];
}

/* Dipakai aksi tingkat farm (pembelian pakan, opname, penyesuaian stok):
 * tidak terikat batch mana pun. */
async function anyActiveCycle(c) {
  const r = await c.query(`SELECT * FROM cycle WHERE status='ACTIVE' ORDER BY dod_date LIMIT 1`);
  return r.rows[0] || null;
}
const jamJkt = d => new Date(d).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Foto yang sha256-nya sudah pernah masuk ditolak — tidak bisa pakai foto lama. */
async function tolakFotoDaurUlang(c, sha) {
  const cfg = await config(c);
  if (!cfg.foto_unik) return;
  const r = await c.query(
    `SELECT a.kind, a.uploaded_at, u.name
       FROM attachment a JOIN app_user u ON u.id = a.uploaded_by
      WHERE a.sha256 = $1
      ORDER BY a.uploaded_at LIMIT 1`, [sha]);
  if (!r.rows.length) return;
  const d = r.rows[0];
  throw new ActionError(
    `Foto ini sudah pernah dipakai (bukti ${d.kind}, ${jamJkt(d.uploaded_at)}, oleh ${d.name}). Ambil foto baru sekarang.`);
}

async function saveAttachment(c, file, entity_type, entity_id, kind, user) {
  if (!file) return null;
  const buf = await file.toBuffer();
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  await tolakFotoDaurUlang(c, sha);
  /* 'papan' = foto papan kandang lewat Telegram (migrasi 037). Telegram menghapus
     waktu pengambilannya, dan OWNER sudah melihat rekapnya, jadi tidak diperiksa
     dan tidak memberi pemberitahuan. Hanya papan.js yang bisa memberi nilai ini. */
  const src = file.source === 'kamera' || file.source === 'papan' ? file.source : 'galeri';

  /* FOTO DARI GALERI: waktunya diperiksa (migrasi 028, diminta Abdur 2 Des 2026).
     Anak kandang mencatat di kertas saat kejadian lalu memindahkannya ke
     aplikasi sore hari, jadi kamera-saat-itu-juga memaksa foto kosong. Yang
     menggantikan penjagaan itu: fotonya boleh lama disimpan di galeri, asal
     diambil HARI INI.
       hari ini            -> diterima
       kemarin atau lama   -> ditolak, tanggalnya disebut
       tidak ada waktunya  -> diterima tapi ditandai; foto lewat WhatsApp atau
                              tangkapan layar memang waktunya terhapus, jadi
                              tidak dilarang, hanya tidak disamakan. */
  let diambil = null;
  if (src === 'galeri') {
    diambil = waktuFoto(buf);
    if (diambil) {
      const kini = hariIniDiFarm();
      if (diambil.tahun !== kini.tahun || diambil.bulan !== kini.bulan || diambil.tanggal !== kini.tanggal)
        throw new ActionError(
          `Foto ini diambil ${diambil.teks}, bukan hari ini. Pakai foto yang diambil hari ini — atau ambil foto baru sekarang.`);
    }
  }

  const ext = (path.extname(file.filename) || '.jpg').toLowerCase().slice(0, 6);
  const name = `${crypto.randomUUID()}${ext}`;
  const dir = process.env.UPLOAD_DIR || './data/uploads';
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, name), buf);
  const url = `/uploads/${name}`;
  await c.query(`INSERT INTO attachment(entity_type,entity_id,kind,file_url,sha256,mime,size_bytes,uploaded_by,source,taken_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [entity_type, entity_id, kind, url, sha, file.mimetype, buf.length, user.id, src,
     diambil ? diambil.iso : null]);
  const ket = src === 'kamera' ? 'kamera langsung'
            : src === 'papan' ? 'grup Telegram (foto papan)'
            : diambil ? `galeri, diambil ${diambil.teks} ${String(diambil.jam).padStart(2,'0')}:${String(diambil.menit).padStart(2,'0')}`
            : 'galeri, waktu pengambilan tidak tercatat di berkasnya';
  await audit(c, user.id, 'UPLOAD', 'attachment', `Upload ${kind} ${name} dari ${ket} (sha256 ${sha.slice(0, 12)}…)`, entity_id);

  /* Pemberitahuan hanya untuk yang waktunya TIDAK bisa dipastikan. Sebelum ini
     setiap foto galeri memberi tahu Manager; sekarang galeri jadi jalur biasa,
     jadi pemberitahuan untuk semuanya hanya akan jadi bising dan diabaikan —
     dan pemberitahuan yang diabaikan sama saja tidak ada. */
  if (src === 'galeri' && !diambil) {
    await notify(c, ['OWNER', 'MANAGER'], 'foto_tanpa_waktu', `Bukti ${kind} tanpa waktu pengambilan`,
      `${user.name} melampirkan foto dari galeri yang berkasnya tidak menyimpan waktu pengambilan. Biasanya karena lewat WhatsApp atau tangkapan layar.`, '/audit');
  }
  return url;
}
/* Foto wajib dipecah per kegiatan sejak migrasi 033: pakan dimatikan karena
   tangan anak kandang kotor oleh pakan basah dan foto ember tidak
   membuktikan beratnya; kematian dan timbang tetap, karena di situ fotonya
   benar-benar jadi bukti. Kegiatan yang tidak disebut (nota, biaya, opname,
   panen) memakai foto_wajib yang lama. */
const requirePhoto = async (c, file, kegiatan) => {
  if (file) return;
  const cfg = await config(c);
  const khusus = kegiatan ? cfg['foto_wajib_' + kegiatan] : undefined;
  const wajib = khusus === undefined || khusus === null ? cfg.foto_wajib : khusus;
  if (wajib) throw new ActionError('Foto bukti wajib dilampirkan.');
};
async function approvalRow(c, entity_type, entity_id, user, role = 'MANAGER') {
  const r = await c.query(`INSERT INTO approval(entity_type,entity_id,required_role,requested_by) VALUES ($1,$2,$3,$4) RETURNING id`, [entity_type, entity_id, role, user.id]);
  return r.rows[0].id;
}
async function notify(c, roles, type, title, body, link) {
  await c.query(`INSERT INTO notification(user_id,type,title,body,link) SELECT id,$2,$3,$4,$5 FROM app_user WHERE role = ANY($1::role_code[]) AND is_active`, [roles, type, title, body, link]);
}

/* ===================================================================
 * MODE EDIT BEBAS — permintaan Abdur 23 Des 2026.
 *
 * Dia diberi dua pilihan: koreksi penuh yang menyimpan nilai lama, atau
 * edit bebas tanpa jejak. Dia memilih yang kedua dengan sadar, setelah
 * diberi tahu apa yang dilepas. Jadi di aksi EDIT_BEBAS dan HAPUS_BEBAS
 * tidak ada baris audit, tidak ada salinan SUPERSEDED, dan nilai lama
 * tidak disimpan di mana pun.
 *
 * Dua pagar yang tetap ada, dan keduanya BUKAN pembatasan atas Abdur:
 *  1. Daftar tabel dan kolom di bawah. Nama tabel tidak bisa dikirim
 *     sebagai parameter SQL, jadi tanpa daftar ini aksi ini bisa menulis
 *     ke tabel apa pun termasuk app_user — itu lubang keamanan, bukan
 *     fitur.
 *  2. Sakelar Mode Edit Bebas di Pengaturan harus menyala, supaya satu
 *     salah klik di layar riwayat tidak menghapus data produksi.
 *
 * Penanda pf.bebas yang melewati seluruh penjaga database dipasang di
 * migrasi 036, dan bersifat lokal transaksi.
 * ================================================================= */
const TABEL_BEBAS = {
  cycle: ['code', 'breed', 'dod_date', 'dod_qty', 'dod_price', 'dod_weight_kg', 'dod_source', 'target_days', 'target_weight_min', 'target_weight_max', 'target_mort_pct', 'stage', 'status', 'close_note'],
  population_tx: ['barn_id', 'type', 'qty', 'occurred_at'],
  feed_transaction: ['barn_id', 'feed_id', 'type', 'qty_kg', 'price_per_kg', 'occurred_at', 'reason', 'status'],
  mortality: ['barn_id', 'qty', 'cause', 'kind', 'note', 'occurred_at', 'status'],
  weight_record: ['barn_id', 'sample_n', 'total_kg', 'occurred_at', 'status'],
  weight_sample: ['weight_kg'],
  expense: ['category', 'amount', 'note', 'occurred_at'],
  barn_condition: ['temp_c', 'humidity_pct', 'litter', 'water', 'behavior', 'note', 'occurred_at'],
  health_record: ['item', 'dose', 'note', 'occurred_at', 'withdrawal_until'],
  inventory_tx: ['qty', 'price_per_unit', 'occurred_at', 'note'],
  feed_stock_opname: ['physical_kg', 'theoretical_kg', 'note', 'occurred_at'],
  sale: ['qty', 'price_per_kg', 'total_kg', 'occurred_at'],
  audit_log: []
};

async function bebasNyala(c) {
  const r = (await c.query(`SELECT value FROM master_config WHERE key='mode_edit_bebas'`)).rows[0];
  return !!r && (r.value === true || r.value === 'true');
}

export const ACTIONS = {
  /* ---------------- INPUT OPERASIONAL ---------------- */
  async FEED_USAGE(c, p, user, file) {
    need(user, ['OWNER', 'MANAGER', 'ANAK_KANDANG']);
    const v = z.object({ kg: z.number().positive().max(2000), barn: z.string(), feedType: z.string().optional(),
      sesi: z.enum(['PAGI', 'SORE']).optional(),
      tanggal: z.string().trim().optional(), alasanMundur: z.string().trim().max(300).optional() }).parse(p);
    await requirePhoto(c, file, 'pakan');
    const b = await barnId(c, v.barn, user); const cy = await cycleOfBarn(c, b, v.barn);
    const feed = (await c.query(`SELECT id, type FROM feed WHERE type=$1 LIMIT 1`, [v.feedType || 'GROWER'])).rows[0] || (await c.query('SELECT id, type FROM feed LIMIT 1')).rows[0];
    // Sesi tidak dipilih: ditentukan dari jam input (sebelum 12.00 WIB = pagi).
    const sesi = v.sesi || (+new Date().toLocaleString('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', hour12: false }) < 12 ? 'PAGI' : 'SORE');

    /* MENGISI HARI YANG TERLEWAT.
       Lembar pakan menampilkan H1 sampai panen, jadi hari yang belum dicatat
       kelihatan — dan harus bisa diisi. Aturannya bukan aturan baru: batas
       mundur yang sama dengan nota pembelian (fn_batas_backdate, bawaan 7
       hari), lewat batas wajib beralasan dan menunggu persetujuan OWNER.
       Dihitung di database supaya backend, trigger, dan layar memakai satu
       rumus — selisih hari kalender menurut zona waktu farm, bukan jam.

       Yang TIDAK dibuka: mengubah angka yang sudah ada. Kalau hari dan sesi
       itu sudah punya catatan, pengisian ditolak dan diarahkan ke pengajuan
       koreksi. Mengisi hari kosong memperbaiki kelalaian; mengubah angka
       yang sudah tercatat bisa menutupi sesuatu. */
    const batas = +(await c.query('SELECT fn_batas_backdate() AS n')).rows[0].n;
    let occurred = null, mundur = 0;
    if (v.tanggal) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v.tanggal)) throw new ActionError('Tanggal pemberian pakan tidak terbaca.');
      const h = await c.query(
        `SELECT ($1::date + TIME '07:00') AT TIME ZONE fn_zona_waktu() AS saat,
                fn_hari_mundur(($1::date + TIME '07:00') AT TIME ZONE fn_zona_waktu()) AS mundur,
                ($1::date > (now() AT TIME ZONE fn_zona_waktu())::date) AS depan`, [v.tanggal]);
      if (!h.rows[0]) throw new ActionError('Tanggal pemberian pakan tidak terbaca.');
      if (h.rows[0].depan) throw new ActionError('Tanggal pemberian pakan tidak boleh di masa depan.');
      occurred = h.rows[0].saat; mundur = +h.rows[0].mundur;
      if (mundur > 0) {
        const sudah = await c.query(
          `SELECT id FROM feed_transaction
            WHERE barn_id=$1 AND type='USAGE' AND sesi=$2 AND deleted_at IS NULL
              AND status <> 'SUPERSEDED'
              AND (occurred_at AT TIME ZONE fn_zona_waktu())::date = $3::date LIMIT 1`,
          [b, sesi, v.tanggal]);
        if (sudah.rows.length) throw new ActionError(
          `Pemberian ${sesi === 'PAGI' ? 'pagi' : 'sore'} tanggal ${v.tanggal} sudah ada catatannya. Untuk mengubah angkanya, ajukan koreksi — mengisi hari kosong dan mengubah angka yang sudah tercatat itu dua hal berbeda.`);
      }
    }
    const koreksi = mundur > batas;
    if (koreksi && (!v.alasanMundur || v.alasanMundur.length < 5))
      throw new ActionError(`Catatan ini mundur ${mundur} hari (batas ${batas} hari), jadi masuk sebagai koreksi. Tulis alasannya, dan nanti harus disetujui Owner.`);
    /* BAHAN YANG DICAMPUR SAAT PEMBERIAN.
       Di kandang Abdur nasi aking tidak ikut diaduk ke campuran kering; dia
       baru dicampur saat pakan mau diberikan, karena dibasahi air. Jadi angka
       yang diisi anak kandang (v.kg) adalah campuran KERING yang diambil dari
       karung — bukan seluruh pakan yang masuk ke bebek.
       Di sini bagian basahnya dihitung dari resep, dikurangi dari stok, dan
       pakan terpakai dicatat sebesar JUMLAH KEDUANYA. Tanpa ini FCR akan
       terlihat jauh lebih bagus dari kenyataan, karena sepertiga pakan yang
       betul-betul dimakan tidak pernah tercatat.
       Air tidak dihitung: air bukan pakan. */
    /* STARTER tidak ikut resep. Starter adalah pakan pabrik jadi yang
       diberikan apa adanya ke DOD — tidak pernah dicampur nasi aking.
       Sebelumnya resep diberlakukan ke semua jenis pakan tanpa dibedakan,
       jadi mencatat starter untuk DOD umur 1 hari pun menuntut stok nasi
       aking. Itu bug, dilaporkan Abdur 24 Des 2026. */
    const pakaiResep = (feed.type || '') !== 'STARTER';
    const campurAkhir = !pakaiResep ? [] : (await c.query(`
      SELECT ri.inventory_id, i.name, i.unit, ri.bagian, COALESCE(s.qty,0) AS stok,
             (SELECT SUM(x.bagian) FROM feed_recipe_item x
               WHERE x.recipe_id = ri.recipe_id AND x.dicampur_awal) AS bagian_kering
        FROM feed_recipe r
        JOIN feed_recipe_item ri ON ri.recipe_id = r.id
        JOIN inventory i ON i.id = ri.inventory_id
        LEFT JOIN v_inventory_stock s ON s.inventory_id = ri.inventory_id
       WHERE r.is_active AND NOT ri.dicampur_awal`)).rows;
    const tambahan = campurAkhir.map(i => ({
      ...i, butuh: Math.round(v.kg * Number(i.bagian) / Number(i.bagian_kering) * 1000) / 1000
    }));
    /* Stok kurang TIDAK lagi menolak catatan. Permintaan Abdur 24 Des 2026:
       pasokan karak dan nasi aking datang harian dan tidak selalu sempat
       diinput, jadi pembukuan gudang sering ketinggalan dari kenyataan.
       Menolak mencatat pakan yang sudah terlanjur diberikan tidak membuat
       stoknya benar — hanya membuat catatan pakannya hilang, dan itu jauh
       lebih mahal: FCR dan HPP berdiri di atas catatan pakan.
       Stoknya dibiarkan minus. Minus itu justru berguna — dia menunjuk
       pembelian yang belum diinput, dan muncul sebagai peringatan di
       halaman Pakan. Kilogram bahan campurnya tetap ikut dihitung ke pakan
       terpakai, karena bebeknya memang memakannya. */
    const stokMinus = tambahan
      .filter(i => Number(i.stok) < i.butuh)
      .map(i => ({ nama: i.name, unit: i.unit, butuh: i.butuh, ada: Number(i.stok),
                   kurang: Math.round((i.butuh - Number(i.stok)) * 1000) / 1000 }));
    const totalKg = Math.round((v.kg + tambahan.reduce((s, i) => s + i.butuh, 0)) * 1000) / 1000;
    const r = await c.query(`INSERT INTO feed_transaction(cycle_id,barn_id,feed_id,type,qty_kg,occurred_at,created_by,sesi,status,locked,backdate_reason)
      VALUES ($1,$2,$3,'USAGE',$4,COALESCE($6,now()),$5,$7,$8,$9,$10) RETURNING id`,
      [cy.id, b, feed.id, -totalKg, user.id, occurred, sesi,
       koreksi ? 'PENDING' : 'APPROVED', !koreksi, koreksi ? v.alasanMundur : null]);
    if (koreksi) {
      await approvalRow(c, 'feed_transaction', r.rows[0].id, user, 'OWNER');
      await notify(c, ['OWNER'], 'approval_pending', `Koreksi catatan pakan mundur ${mundur} hari`,
        `${totalKg} kg — Kandang ${v.barn}, tanggal ${v.tanggal}, alasan: ${v.alasanMundur}`, '/persetujuan');
    }
    /* Bahan campuran akhir dikurangi dari stok sekarang juga, juga untuk
       catatan mundur yang masih menunggu persetujuan: akingnya memang sudah
       habis dipakai hari itu, dan stok adalah barang fisik. Yang ditahan
       persetujuan adalah apakah kilogramnya ikut dihitung di FCR dan HPP,
       bukan apakah barangnya sudah keluar gudang. */
    for (const i of tambahan)
      await c.query(`INSERT INTO inventory_tx(inventory_id,type,qty,ref_type,ref_id,note,occurred_at,created_by)
        VALUES ($1,'OUT',$2,'feed_usage',$3,$4,COALESCE($6,now()),$5)`,
        [i.inventory_id, -i.butuh, r.rows[0].id, `Campuran akhir untuk ${v.kg} kg pakan kering`, user.id, occurred]);
    const photo = await saveAttachment(c, file, 'feed_transaction', r.rows[0].id, 'pakan', user);
    const rinci = tambahan.length ? ` (kering ${v.kg} kg + ${tambahan.map(i => `${i.name} ${i.butuh} ${i.unit}`).join(', ')})` : '';
    const kapan = v.tanggal ? ` — tanggal ${v.tanggal}${mundur > 0 ? ` (mundur ${mundur} hari${koreksi ? ', menunggu approval' : ''})` : ''}` : '';
    await audit(c, user.id, 'CREATE', 'feed_transaction', `Input pakan ${totalKg} kg${rinci} — Kandang ${v.barn}${kapan}${photo ? ' — Bukti ' + photo : ''}`, r.rows[0].id);
    return { id: r.rows[0].id, photo, sesi, totalKg, mundur, koreksi, stokMinus,
      tambahan: tambahan.map(i => ({ nama: i.name, qty: i.butuh, unit: i.unit })) };
  },
  async MORTALITY(c, p, user, file) {
    need(user, ['OWNER', 'MANAGER', 'ANAK_KANDANG']);
    /* kind: MATI (mati sendiri) atau AFKIR (sengaja disingkirkan). Lihat
       migrasi 024 — dicampur, persentase mortalitas tidak bisa dibaca.
       Default MATI supaya pemanggil lama tetap jalan apa adanya. */
    const v = z.object({ qty: z.number().int().positive().max(500), barn: z.string(), cause: z.string().min(1),
      kind: z.enum(['MATI', 'AFKIR']).optional(), note: z.string().optional() }).parse(p);
    await requirePhoto(c, file, 'kematian');
    const kind = v.kind || 'MATI';
    const b = await barnId(c, v.barn, user); const cy = await cycleOfBarn(c, b, v.barn);
    const pop = (await c.query('SELECT population FROM v_population WHERE cycle_id=$1 AND barn_id=$2', [cy.id, b])).rows[0]?.population || 0;
    const kata = kind === 'AFKIR' ? 'Afkir' : 'Mati';
    if (v.qty > pop) throw new ActionError(`Jumlah ${kata.toLowerCase()} (${v.qty}) melebihi populasi kandang (${pop}).`);
    const r = await c.query(`INSERT INTO mortality(cycle_id,barn_id,qty,cause,kind,note,occurred_at,created_by) VALUES ($1,$2,$3,$4,$5,$6,now(),$7) RETURNING id`, [cy.id, b, v.qty, v.cause, kind, v.note || null, user.id]);
    const photo = await saveAttachment(c, file, 'mortality', r.rows[0].id, 'kematian', user);
    /* Batas harian hanya berlaku untuk MATI. Afkir itu keputusan peternak,
       bukan gejala — memperingatkannya hanya membuat peringatan jadi bising
       dan lama-lama diabaikan. */
    const cfg = await config(c); const warn = kind === 'MATI' && v.qty >= +cfg.batas_mortalitas_harian;
    await audit(c, user.id, 'CREATE', 'mortality', `Bebek ${kata.toLowerCase()} ${v.qty} ekor — Kandang ${v.barn} — ${v.cause}${warn ? ' (WARNING)' : ''}`, r.rows[0].id);
    if (warn) await notify(c, ['OWNER', 'MANAGER'], 'mortality_abnormal', `Kematian ${v.qty} ekor di Kandang ${v.barn}`, 'Di atas batas harian — perlu verifikasi', '/populasi');
    return { id: r.rows[0].id, photo, warning: warn };
  },
  /* Timbang. Dua cara mencatat, dua-duanya sah:
       berat[]  — berat tiap ekor sampel. Dari sini keseragaman bisa dihitung
                  (migrasi 027): rata-rata 1,3 kg bisa berarti semua bebek
                  1,3 kg, bisa juga separuh 0,9 dan separuh 1,7 — beda jauh
                  harganya, dan tidak bisa ditebak dari totalnya saja.
       n+total  — cara lama, satu total untuk sekian ekor. Tetap diterima
                  karena menimbang satu per satu menambah kerja anak kandang;
                  keseragamannya saja yang tidak diketahui, dan layar
                  menyebutkan itu, bukan mengarang angka.
     Ditambah PENJAGA ANGKA JANGGAL: satu salah ketik (12,5 kg untuk 10 ekor
     yang maksudnya 1,25) merusak ADG, FCR, dan perkiraan tanggal panen
     sekaligus. Kalau angkanya tidak masuk akal dibanding timbangan terakhir
     kandang itu, catatan DITOLAK dengan penjelasan, dan baru diterima kalau
     pencatat menegaskan yakin. Penjaganya di server, bukan cuma di layar,
     supaya jalur mana pun kena. */
  async WEIGHT(c, p, user, file) {
    need(user, ['OWNER', 'MANAGER', 'ANAK_KANDANG']);
    const v = z.object({
      n: z.number().int().min(1).max(200).optional(),
      total: z.number().positive().max(1000).optional(),
      berat: z.array(z.number().positive().max(10)).min(1).max(200).optional(),
      barn: z.string(), yakin: z.boolean().optional(),
    }).parse(p);
    if (!v.berat && !(v.n && v.total))
      throw new ActionError('Isi berat tiap ekor, atau jumlah ekor beserta total beratnya.');
    const n = v.berat ? v.berat.length : v.n;
    const total = v.berat ? Math.round(v.berat.reduce((a, x) => a + x, 0) * 1000) / 1000 : v.total;
    const rata = total / n;
    await requirePhoto(c, file, 'timbang');
    const b = await barnId(c, v.barn, user); const cy = await cycleOfBarn(c, b, v.barn);

    /* Penjaga. Semua ambangnya dibandingkan dengan timbangan TERAKHIR kandang
       ini di siklus ini — bukan angka mutlak dari buku, supaya tidak memaksakan
       asumsi ke farm Abdur. */
    if (!v.yakin) {
      const soal = [];
      const pop = (await c.query(
        `SELECT COALESCE(SUM(qty),0)::int n FROM population_tx WHERE cycle_id=$1 AND barn_id=$2`, [cy.id, b])).rows[0].n;
      if (pop >= 100 && n < 10)
        soal.push(`sampel cuma ${n} ekor dari ${pop} ekor di kandang — terlalu sedikit untuk mewakili`);
      const lalu = (await c.query(
        `SELECT avg_kg, occurred_at FROM weight_record
          WHERE cycle_id=$1 AND barn_id=$2 AND deleted_at IS NULL AND status<>'SUPERSEDED'
          ORDER BY occurred_at DESC LIMIT 1`, [cy.id, b])).rows[0];
      if (lalu) {
        const lama = +lalu.avg_kg;
        const hari = Math.max(1, Math.round((Date.now() - new Date(lalu.occurred_at).getTime()) / 86400000));
        const naikPerHari = (rata - lama) / hari * 1000;   // gram per hari
        if (rata < lama)
          soal.push(`bobot turun dari ${lama.toFixed(2)} kg jadi ${rata.toFixed(2)} kg — bebek tidak menyusut`);
        else if (naikPerHari > 200)
          soal.push(`naik ${Math.round(naikPerHari)} gram/hari dari ${lama.toFixed(2)} kg — terlalu cepat untuk bebek Peking`);
      }
      if (soal.length)
        throw new ActionError(
          `Angkanya perlu dipastikan dulu: ${soal.join('; ')}. Rata-rata yang akan tersimpan ${rata.toFixed(2)} kg dari ${n} ekor. Kalau memang benar, centang "Saya sudah cek, angkanya benar" lalu simpan lagi.`);
    }

    const r = await c.query(`INSERT INTO weight_record(cycle_id,barn_id,sample_n,total_kg,occurred_at,created_by) VALUES ($1,$2,$3,$4,now(),$5) RETURNING id, avg_kg`, [cy.id, b, n, total, user.id]);
    if (v.berat) {
      const nilai = v.berat.map((kg, i) => `($1,${i + 1},${(+kg).toFixed(3)})`).join(',');
      await c.query(`INSERT INTO weight_sample(record_id,urut,kg) VALUES ${nilai}`, [r.rows[0].id]);
    }
    const photo = await saveAttachment(c, file, 'weight_record', r.rows[0].id, 'timbangan', user);
    await audit(c, user.id, 'CREATE', 'weight_record',
      `Timbang ${n} ekor, total ${total} kg, rata-rata ${(+r.rows[0].avg_kg).toFixed(2)} kg — Kandang ${v.barn}` +
      (v.berat ? ' (ditimbang satu per satu)' : ' (total saja)') + (v.yakin ? ' — ditegaskan pencatat' : ''),
      r.rows[0].id);
    return { id: r.rows[0].id, avg: +r.rows[0].avg_kg, photo };
  },
  async BARN_CONDITION(c, p, user, file) {
    need(user, ['OWNER', 'MANAGER', 'ANAK_KANDANG']);
    const v = z.object({ barn: z.string(), temp: z.number(), hum: z.number(), litter: z.enum(['Kering', 'Agak lembab', 'Basah']), water: z.enum(['Lancar', 'Tersendat', 'Kosong']), behavior: z.enum(['Aktif', 'Lesu', 'Menggerombol']).optional(), note: z.string().optional() }).parse(p);
    const b = await barnId(c, v.barn, user); const cy = await cycleOfBarn(c, b, v.barn);
    const r = await c.query(`INSERT INTO barn_condition(cycle_id,barn_id,temp_c,humidity_pct,litter,water,behavior,note,occurred_at,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),$9) RETURNING id`, [cy.id, b, v.temp, v.hum, v.litter, v.water, v.behavior || 'Aktif', v.note || null, user.id]);
    await saveAttachment(c, file, 'barn_condition', r.rows[0].id, 'kandang', user);
    await audit(c, user.id, 'CREATE', 'barn_condition', `Kondisi kandang ${v.barn}: ${v.temp}°C, ${v.hum}%, sekam ${v.litter}, air ${v.water}`, r.rows[0].id);
    return { id: r.rows[0].id };
  },
  async HEALTH(c, p, user, file) {
    need(user, ['OWNER', 'MANAGER', 'ANAK_KANDANG']);
    const v = z.object({ barn: z.string(), type: z.enum(['Vaksinasi', 'Vitamin', 'Pengobatan', 'Observasi']), item: z.string().min(1), dose: z.string().optional(), note: z.string().optional() }).parse(p);
    if (v.barn === 'ALL') throw new ActionError('Pilih kandangnya. Tindakan kesehatan dicatat per kandang karena tiap kandang beda umur dan beda batch.');
    const b = await barnId(c, v.barn, user); const cy = await cycleOfBarn(c, b, v.barn);
    if (v.barn === 'ALL' && user.role === 'ANAK_KANDANG') deny();
    const t = { Vaksinasi: 'VACCINE', Vitamin: 'VITAMIN', Pengobatan: 'TREATMENT', Observasi: 'OBSERVATION' }[v.type];
    const r = await c.query(`INSERT INTO health_record(cycle_id,barn_id,type,item,dose,note,occurred_at,created_by) VALUES ($1,$2,$3,$4,$5,$6,now(),$7) RETURNING id`, [cy.id, b, t, v.item, v.dose || null, v.note || null, user.id]);
    await saveAttachment(c, file, 'health_record', r.rows[0].id, 'kesehatan', user);
    await audit(c, user.id, 'CREATE', 'health_record', `${v.type}: ${v.item} — ${v.barn === 'ALL' ? 'Semua kandang' : 'Kandang ' + v.barn}`, r.rows[0].id);
    return { id: r.rows[0].id };
  },

  /* ---------------- KOREKSI & APPROVAL ---------------- */
  async CORRECTION_REQUEST(c, p, user, file) {
    const v = z.object({ type: z.enum(['FEED', 'MORT', 'WEIGHT']), recordId: uuid, newVal: z.number().nonnegative(), reason: z.string().min(3) }).parse(p);
    const table = { FEED: 'feed_transaction', MORT: 'mortality', WEIGHT: 'weight_record' }[v.type];
    const rec = (await c.query(`SELECT * FROM ${table} WHERE id=$1`, [v.recordId])).rows[0];
    if (!rec) throw new ActionError('Record tidak ditemukan.');
    if (user.role === 'ANAK_KANDANG' && rec.created_by !== user.id) deny('Anda hanya boleh mengajukan koreksi untuk input Anda sendiri.');
    if (rec.status === 'SUPERSEDED') throw new ActionError('Record ini sudah digantikan versi baru.');
    const pending = await c.query(`SELECT 1 FROM correction_request cr JOIN approval a ON a.id=cr.approval_id WHERE cr.entity_id=$1 AND a.status='PENDING'`, [v.recordId]);
    if (pending.rows.length) throw new ActionError('Sudah ada koreksi yang menunggu untuk record ini.');
    const oldVal = v.type === 'FEED' ? -Number(rec.qty_kg) : v.type === 'MORT' ? rec.qty : Number(rec.total_kg);
    const field = v.type === 'FEED' ? 'qty_kg' : v.type === 'MORT' ? 'qty' : 'total_kg';
    // approval dulu (FK), lalu correction; entity_id approval diisi setelah correction ada
    const apId = await approvalRow(c, 'correction_request', crypto.randomUUID(), user, 'MANAGER');
    const cr2 = await c.query(`INSERT INTO correction_request(entity_type,entity_id,field,old_value,new_value,reason,approval_id,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [table, v.recordId, field, JSON.stringify(oldVal), JSON.stringify(v.newVal), v.reason, apId, user.id]);
    await c.query('UPDATE approval SET entity_id=$1 WHERE id=$2', [cr2.rows[0].id, apId]);
    await saveAttachment(c, file, 'correction_request', cr2.rows[0].id, 'koreksi', user);
    await audit(c, user.id, 'CORRECTION', table, `Ajukan koreksi ${v.recordId.slice(0, 8)}: ${oldVal} → ${v.newVal} — ${v.reason}`, cr2.rows[0].id);
    await notify(c, ['OWNER', 'MANAGER'], 'correction_request', 'Permintaan koreksi baru', v.reason, '/persetujuan');
    return { id: cr2.rows[0].id };
  },
  async APPROVE(c, p, user) {
    need(user, ['OWNER', 'ADMIN', 'MANAGER']);
    const v = z.object({ kind: z.enum(['CORRECTION', 'ORDER', 'PURCHASE', 'EXPENSE']), id: z.string() }).parse(p);
    const cfg = await config(c); const big = +cfg.ambang_approval_rp;
    if (v.kind === 'CORRECTION') {
      const cr = (await c.query(`SELECT cr.*, a.status a_status, a.requested_by FROM correction_request cr JOIN approval a ON a.id=cr.approval_id WHERE cr.id=$1`, [v.id])).rows[0];
      if (!cr || cr.a_status !== 'PENDING') throw new ActionError('Permintaan tidak ditemukan atau sudah diputuskan.');
      if (cr.requested_by === user.id) deny('Tidak boleh menyetujui permintaan sendiri.');
      const rec = (await c.query(`SELECT * FROM ${cr.entity_type} WHERE id=$1`, [cr.entity_id])).rows[0];
      const nv = Number(cr.new_value); let newId;
      if (cr.entity_type === 'feed_transaction') {
        newId = (await c.query(`INSERT INTO feed_transaction(cycle_id,barn_id,feed_id,type,qty_kg,occurred_at,reason,supersedes_id,status,locked,created_by,updated_by) VALUES ($1,$2,$3,'USAGE',$4,$5,$6,$7,'APPROVED',true,$8,$9) RETURNING id`,
          [rec.cycle_id, rec.barn_id, rec.feed_id, -nv, rec.occurred_at, cr.reason, rec.id, rec.created_by, user.id])).rows[0].id;
      } else if (cr.entity_type === 'mortality') {
        newId = (await c.query(`INSERT INTO mortality(cycle_id,barn_id,qty,cause,note,occurred_at,supersedes_id,status,locked,created_by,updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,'APPROVED',true,$8,$9) RETURNING id`,
          [rec.cycle_id, rec.barn_id, nv, rec.cause, rec.note, rec.occurred_at, rec.id, rec.created_by, user.id])).rows[0].id;
        // batalkan ledger DEATH lama dengan transaksi CORRECTION (+qty lama)
        await c.query(`INSERT INTO population_tx(cycle_id,barn_id,type,qty,ref_type,ref_id,occurred_at,created_by) VALUES ($1,$2,'CORRECTION',$3,'correction_request',$4,now(),$5)`, [rec.cycle_id, rec.barn_id, rec.qty, cr.id, user.id]);
      } else {
        newId = (await c.query(`INSERT INTO weight_record(cycle_id,barn_id,sample_n,total_kg,occurred_at,supersedes_id,status,locked,created_by,updated_by) VALUES ($1,$2,$3,$4,$5,$6,'APPROVED',true,$7,$8) RETURNING id`,
          [rec.cycle_id, rec.barn_id, rec.sample_n, nv, rec.occurred_at, rec.id, rec.created_by, user.id])).rows[0].id;
      }
      await c.query(`UPDATE ${cr.entity_type} SET status='SUPERSEDED', updated_by=$2 WHERE id=$1`, [rec.id, user.id]);
      await c.query(`UPDATE correction_request SET new_entity_id=$1 WHERE id=$2`, [newId, cr.id]);
      await c.query(`UPDATE approval SET status='APPROVED', decided_by=$1, decided_at=now() WHERE id=$2`, [user.id, cr.approval_id]);
      await audit(c, user.id, 'APPROVE', 'correction_request', `Koreksi ${cr.entity_type} disetujui: ${cr.old_value} → ${cr.new_value}. Versi lama tetap tersimpan (SUPERSEDED).`, cr.id, { value: cr.old_value }, { value: cr.new_value });
      return { newId };
    }
    if (v.kind === 'ORDER') {
      const o = (await c.query(`SELECT * FROM "order" WHERE code=$1 OR id::text=$1`, [v.id])).rows[0];
      if (!o || o.status !== 'PENDING_APPROVAL') throw new ActionError('Order tidak dalam status menunggu approval.');
      // Order sampai ke PENDING_APPROVAL hanya karena nilainya melewati ambang,
      // jadi menyetujuinya adalah keputusan keuangan: OWNER/ADMIN saja.
      if (!['OWNER', 'ADMIN'].includes(user.role)) deny('Order di atas ambang hanya bisa disetujui Owner atau Admin.');
      /* Aturan empat mata (constraint approval_check2 di database): yang mengajukan
         tidak boleh menyetujui pengajuannya sendiri. Dicegat di sini supaya
         pesannya bisa dibaca, bukan pesan constraint mentah. */
      {
        const ap = (await c.query(`SELECT requested_by FROM approval WHERE entity_type='order' AND entity_id=$1 AND status='PENDING' LIMIT 1`, [o.id])).rows[0];
        if (ap && ap.requested_by === user.id) {
          throw new ActionError('Order ini Anda sendiri yang mengajukan, jadi tidak bisa Anda setujui sendiri. Minta Owner atau Admin lain yang memutuskan.');
        }
      }
      await c.query(`UPDATE "order" SET status='CONFIRMED', decided_by=$1, decided_at=now() WHERE id=$2`, [user.id, o.id]);
      await c.query('SELECT fn_order_apply_stock($1,$2)', [o.id, user.id]);
      await c.query(`UPDATE approval SET status='APPROVED', decided_by=$1, decided_at=now() WHERE entity_type='order' AND entity_id=$2 AND status='PENDING'`, [user.id, o.id]);
      await audit(c, user.id, 'APPROVE', 'order', `Order ${o.code} disetujui — stok berkurang`, o.id);
      return {};
    }
    if (v.kind === 'PURCHASE') {
      const pch = (await c.query(`SELECT * FROM feed_transaction WHERE id=$1 AND type='PURCHASE'`, [v.id])).rows[0];
      if (!pch || pch.status !== 'PENDING') throw new ActionError('Pembelian tidak dalam status menunggu.');
      if (Number(pch.qty_kg) * Number(pch.price_per_kg) > big && user.role !== 'OWNER') deny('Pembelian di atas ambang hanya bisa disetujui OWNER.');
      await c.query(`UPDATE feed_transaction SET status='APPROVED', locked=true, locked_at=now(), updated_by=$1 WHERE id=$2`, [user.id, pch.id]);
      await c.query(`UPDATE approval SET status='APPROVED', decided_by=$1, decided_at=now() WHERE entity_type='feed_transaction' AND entity_id=$2 AND status='PENDING'`, [user.id, pch.id]);
      await audit(c, user.id, 'APPROVE', 'feed_transaction', `Pembelian pakan ${pch.qty_kg} kg disetujui — ${rp(pch.qty_kg * pch.price_per_kg)}`, pch.id);
      return {};
    }
    const e = (await c.query(`SELECT * FROM expense WHERE id=$1`, [v.id])).rows[0];
    if (!e || e.status !== 'PENDING') throw new ActionError('Biaya tidak dalam status menunggu.');
    if (Number(e.amount) > big && user.role !== 'OWNER') deny('Biaya di atas ambang hanya bisa disetujui OWNER.');
    await c.query(`UPDATE expense SET status='APPROVED', locked=true, locked_at=now(), updated_by=$1 WHERE id=$2`, [user.id, e.id]);
    await c.query(`UPDATE approval SET status='APPROVED', decided_by=$1, decided_at=now() WHERE entity_type='expense' AND entity_id=$2 AND status='PENDING'`, [user.id, e.id]);
    await audit(c, user.id, 'APPROVE', 'expense', `Biaya ${e.category} ${rp(e.amount)} disetujui`, e.id);
    return {};
  },
  async REJECT(c, p, user) {
    need(user, ['OWNER', 'MANAGER']);
    const v = z.object({ kind: z.enum(['CORRECTION', 'ORDER', 'PURCHASE', 'EXPENSE']), id: z.string(), reason: z.string().min(3) }).parse(p);
    const map = { CORRECTION: ['correction_request', 'correction_request'], ORDER: ['order', '"order"'], PURCHASE: ['feed_transaction', 'feed_transaction'], EXPENSE: ['expense', 'expense'] };
    const [etype, table] = map[v.kind];
    let id = v.id;
    if (v.kind === 'ORDER') { const o = (await c.query(`SELECT id FROM "order" WHERE code=$1 OR id::text=$1`, [v.id])).rows[0]; if (!o) throw new ActionError('Order tidak ditemukan.'); id = o.id; await c.query(`UPDATE "order" SET status='CANCELLED', decided_by=$1, decided_at=now() WHERE id=$2`, [user.id, id]); }
    else if (v.kind !== 'CORRECTION') await c.query(`UPDATE ${table} SET status='REJECTED', updated_by=$1 WHERE id=$2 AND status='PENDING'`, [user.id, id]);
    const ap = await c.query(`UPDATE approval SET status='REJECTED', decided_by=$1, decided_at=now(), reject_reason=$2 WHERE entity_type=$3 AND entity_id=$4 AND status='PENDING' RETURNING id`, [user.id, v.reason, etype, id]);
    if (!ap.rows.length && v.kind === 'CORRECTION') throw new ActionError('Permintaan tidak ditemukan atau sudah diputuskan.');
    await audit(c, user.id, 'REJECT', etype, `${v.kind} ${String(id).slice(0, 8)} ditolak: ${v.reason}`, id);
    return {};
  },

  /* ---------------- ADMIN / KOMERSIAL ---------------- */
  async FEED_PURCHASE(c, p, user, file) {
    need(user, ['OWNER', 'ADMIN']);
    const v = z.object({ qty: z.number().positive(), price: z.number().positive(), vendor: z.string().min(1), ref: z.string().min(1), feedType: z.string().optional(),
      tanggal: z.string().trim().optional(), alasanMundur: z.string().trim().max(300).optional() }).parse(p);
    await requirePhoto(c, file);
    const cfg = await config(c);
    /* Tanggal nota boleh dimundurkan — nota memang kadang baru ketemu belakangan.
       Tapi lewat batas (bawaan 7 hari) nota itu jadi KOREKSI: wajib beralasan,
       masuk sebagai PENDING, dan hanya OWNER yang boleh menyetujui.
       Tanggal kejadian (occurred_at) dan waktu input sebenarnya (created_at)
       disimpan terpisah, jadi keterlambatannya selalu bisa dilihat.
       Aturan yang sama juga dijaga trigger fn_backdate_guard di database,
       supaya tetap berlaku lewat jalur mana pun. */
    /* Hari mundur dihitung DI DATABASE lewat fn_hari_mundur(), bukan di sini.
       Dengan begitu backend, trigger, dan layar memakai satu rumus yang sama:
       selisih tanggal kalender menurut zona waktu farm (Asia/Jakarta), bukan
       selisih jam. Server yang menentukan — angka dari layar hanya petunjuk. */
    const batas = +(await c.query('SELECT fn_batas_backdate() AS n')).rows[0].n;
    let occurred = null, mundur = 0;
    if (v.tanggal) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v.tanggal)) throw new ActionError('Tanggal nota tidak terbaca.');
      const h = await c.query(
        `SELECT ($1::date + TIME '07:00') AT TIME ZONE fn_zona_waktu() AS saat,
                fn_hari_mundur(($1::date + TIME '07:00') AT TIME ZONE fn_zona_waktu()) AS mundur`, [v.tanggal]);
      if (!h.rows[0]) throw new ActionError('Tanggal nota tidak terbaca.');
      occurred = h.rows[0].saat;
      mundur = +h.rows[0].mundur;
      const depan = (await c.query(
        `SELECT ($1::date > (now() AT TIME ZONE fn_zona_waktu())::date) AS y`, [v.tanggal])).rows[0].y;
      if (depan) throw new ActionError('Tanggal nota tidak boleh di masa depan.');
    }
    const koreksi = mundur > batas;
    if (koreksi && (!v.alasanMundur || v.alasanMundur.length < 5)) {
      throw new ActionError(`Nota ini mundur ${mundur} hari (batas ${batas} hari), jadi masuk sebagai koreksi. Tulis alasannya, dan nanti harus disetujui Owner.`);
    }
    const cy = { id: null };   // pembelian pakan masuk stok farm, bukan batch tertentu
    const feed = (await c.query(`SELECT id FROM feed WHERE type=$1 LIMIT 1`, [v.feedType || 'GROWER'])).rows[0] || (await c.query('SELECT id FROM feed LIMIT 1')).rows[0];
    // Nota koreksi SELALU menunggu persetujuan, berapa pun nilainya.
    const big = koreksi || v.qty * v.price > +cfg.ambang_approval_rp;
    const r = await c.query(`INSERT INTO feed_transaction(cycle_id,feed_id,type,qty_kg,price_per_kg,vendor,ref_no,occurred_at,status,locked,created_by,backdate_reason) VALUES ($1,$2,'PURCHASE',$3,$4,$5,$6,COALESCE($10,now()),$7,$8,$9,$11) RETURNING id`,
      [cy.id, feed.id, v.qty, v.price, v.vendor, v.ref, big ? 'PENDING' : 'APPROVED', !big, user.id,
       occurred, koreksi ? v.alasanMundur : null]);
    if (big) {
      await approvalRow(c, 'feed_transaction', r.rows[0].id, user, 'OWNER');
      await notify(c, ['OWNER'], 'approval_pending',
        koreksi ? `Koreksi nota pakan mundur ${mundur} hari` : 'Pembelian pakan menunggu approval',
        `${v.qty} kg — ${rp(v.qty * v.price)}${koreksi ? ` — tanggal nota ${v.tanggal}, alasan: ${v.alasanMundur}` : ''}`, '/persetujuan');
    }
    await saveAttachment(c, file, 'feed_transaction', r.rows[0].id, 'nota', user);
    await audit(c, user.id, 'CREATE', 'feed_transaction', `Pembelian pakan ${v.qty} kg — ${rp(v.qty * v.price)}${big ? ' (menunggu approval)' : ''}`, r.rows[0].id);
    return { id: r.rows[0].id, pending: big };
  },
  /* Biaya tambahan satu kandang (obat, sekam, gas, dll). Opsional, boleh tanpa nota,
     boleh dicatat anak kandang. DOD dan pakan tidak lewat sini: keduanya sudah dihitung sendiri. */
  async BIAYA_KANDANG(c, p, user, file) {
    need(user, ['OWNER', 'MANAGER', 'ADMIN', 'ANAK_KANDANG']);
    const catMap = { Obat: 'OBAT', Vitamin: 'VITAMIN', Sekam: 'SEKAM', Listrik: 'LISTRIK', Gas: 'GAS', 'Tenaga kerja': 'TENAGA_KERJA', Transport: 'TRANSPORT', Peralatan: 'PERALATAN', Perbaikan: 'MAINTENANCE', Lainnya: 'LAIN' };
    const v = z.object({ barn: z.string().min(1), cat: z.string(), amount: z.number().positive().max(1e10), ket: z.string().trim().max(200).optional() }).parse(p);
    if (!catMap[v.cat]) throw new ActionError('Jenis biaya tidak dikenal.');
    const bb = await barnId(c, v.barn, user); const cy = await cycleOfBarn(c, bb, v.barn);
    const cfg = await config(c); const big = v.amount > +cfg.ambang_approval_rp;
    const r = await c.query(`INSERT INTO expense(cycle_id,category,amount,vendor,ref_no,occurred_at,status,created_by) VALUES ($1,$2,$3,$4,$5,CURRENT_DATE,$6,$7) RETURNING id`,
      [cy.id, catMap[v.cat], v.amount, v.ket || '-', file ? 'NOTA' : 'TANPA-NOTA', big ? 'PENDING' : 'APPROVED', user.id]);
    if (big) { await approvalRow(c, 'expense', r.rows[0].id, user, 'OWNER'); await notify(c, ['OWNER'], 'approval_pending', 'Biaya kandang menunggu approval', `${v.cat} ${rp(v.amount)} — Kandang ${v.barn}`, '/persetujuan'); }
    if (file) await saveAttachment(c, file, 'expense', r.rows[0].id, 'nota', user);
    await audit(c, user.id, 'CREATE', 'expense', `Biaya ${v.cat} ${rp(v.amount)} — Kandang ${v.barn}, batch ${cy.code}${file ? '' : ' (tanpa nota)'}${big ? ' (menunggu approval)' : ''}`, r.rows[0].id);
    return { id: r.rows[0].id, pending: big };
  },
  async EXPENSE(c, p, user, file) {
    need(user, ['OWNER', 'ADMIN']);
    /* T-6: kategori DOD dan Pakan SENGAJA tidak ada di sini.
       Biaya DOD sudah dihitung dari cycle.dod_qty x cycle.dod_price, dan biaya
       pakan dari feed_transaction USAGE x harga nota. Mencatatnya lagi sebagai
       expense membuat v_cycle_cost menjumlahkannya dua kali — terukur Rp 999.000
       pada pengujian. Formulir memang tidak menawarkannya, tapi dulu aksi ini
       masih menerimanya lewat permintaan langsung. */
    const catMap = { Vitamin: 'VITAMIN', Obat: 'OBAT', Listrik: 'LISTRIK', Gas: 'GAS', Sekam: 'SEKAM', 'Tenaga kerja': 'TENAGA_KERJA', Transport: 'TRANSPORT', Peralatan: 'PERALATAN', Maintenance: 'MAINTENANCE', Sewa: 'SEWA', 'Biaya lain': 'LAIN' };
    if (/^(dod|pakan)$/i.test(String(p && p.cat || '').trim())) {
      throw new ActionError('Biaya DOD dan pakan tidak dicatat di sini — keduanya sudah dihitung otomatis dari data bibit dan pemakaian pakan. Mencatatnya lagi akan menghitung dua kali.');
    }
    const v = z.object({ cat: z.string(), amount: z.number().positive(), vendor: z.string().min(1), ref: z.string().min(1), barn: z.string().optional(),
      periodeDari: z.string().trim().optional(), periodeSampai: z.string().trim().optional() }).parse(p);
    if (!catMap[v.cat]) throw new ActionError('Kategori tidak dikenal.');
    await requirePhoto(c, file);
    const cfg = await config(c); const big = v.amount > +cfg.ambang_approval_rp;
    // Biaya boleh ditempelkan ke satu batch (lewat kandangnya). Tanpa itu jadi
    // biaya umum farm - listrik, gaji, sewa - yang memang bukan milik satu batch.
    let cy = { id: null };
    if (v.barn) { const bb = await barnId(c, v.barn, user); cy = await cycleOfBarn(c, bb, v.barn); }

    /* T-8: biaya tingkat farm (gaji, listrik, sewa) dibagi ke tiap batch
       menurut ekor-hari, jadi sistem harus tahu PERIODE mana yang dibebani.
       Tagihan listrik bulan November dibagi ke hari-hari bulan November,
       bukan ke tanggal tagihannya dibayar. Tanpa periode, biayanya menggantung
       dan tidak pernah masuk HPP mana pun. Penjaga database juga menolaknya;
       pemeriksaan di sini hanya supaya pesannya enak dibaca. */
    let pDari = null, pSampai = null;
    if (!cy.id) {
      const iso = /^\d{4}-\d{2}-\d{2}$/;
      if (!v.periodeDari || !v.periodeSampai) {
        /* Tanpa periode yang disebut, dipakai bulan berjalan menurut kalender
           farm — itu keadaan paling umum: biaya bulan ini, dicatat bulan ini. */
        const b = (await c.query(
          `SELECT date_trunc('month', (now() AT TIME ZONE fn_zona_waktu())::date)::date AS d,
                  (date_trunc('month', (now() AT TIME ZONE fn_zona_waktu())::date)
                     + interval '1 month - 1 day')::date AS s`)).rows[0];
        pDari = b.d; pSampai = b.s;
      } else {
        if (!iso.test(v.periodeDari) || !iso.test(v.periodeSampai))
          throw new ActionError('Tanggal periode tidak terbaca. Pakai bentuk tahun-bulan-tanggal.');
        if (v.periodeSampai < v.periodeDari)
          throw new ActionError('Periode terbalik: tanggal akhir lebih awal dari tanggal mulai.');
        pDari = v.periodeDari; pSampai = v.periodeSampai;
      }
    } else if (v.periodeDari || v.periodeSampai) {
      throw new ActionError('Periode hanya untuk biaya tingkat farm. Biaya yang menempel pada satu kandang memakai tanggal kejadian.');
    }

    const r = await c.query(`INSERT INTO expense(cycle_id,category,amount,vendor,ref_no,occurred_at,status,periode_dari,periode_sampai,created_by) VALUES ($1,$2,$3,$4,$5,CURRENT_DATE,$6,$7,$8,$9) RETURNING id`, [cy.id, catMap[v.cat], v.amount, v.vendor, v.ref, big ? 'PENDING' : 'APPROVED', pDari, pSampai, user.id]);
    if (big) await approvalRow(c, 'expense', r.rows[0].id, user, 'OWNER');
    await saveAttachment(c, file, 'expense', r.rows[0].id, 'nota', user);
    await audit(c, user.id, 'CREATE', 'expense', `Biaya ${v.cat} ${rp(v.amount)} — ${v.vendor}${cy.id ? '' : ` · biaya farm periode ${pDari} s/d ${pSampai}, dibagi ke batch menurut ekor-hari`}${big ? ' (menunggu approval)' : ''}`, r.rows[0].id);
    return { id: r.rows[0].id, pending: big };
  },
  async OPNAME(c, p, user, file) {
    need(user, ['OWNER', 'MANAGER', 'ADMIN']);
    const v = z.object({ physical: z.number().nonnegative(), note: z.string().optional() }).parse(p);
    await requirePhoto(c, file);
    const feed = (await c.query('SELECT feed_id, theoretical_kg FROM v_feed_stock ORDER BY theoretical_kg DESC NULLS LAST LIMIT 1')).rows[0] || { feed_id: (await c.query('SELECT id FROM feed LIMIT 1')).rows[0].id, theoretical_kg: 0 };
    const theo = Number((await c.query('SELECT COALESCE(SUM(theoretical_kg),0) t FROM v_feed_stock')).rows[0].t);
    const r = await c.query(`INSERT INTO feed_stock_opname(feed_id,physical_kg,theoretical_kg,note,occurred_at,created_by) VALUES ($1,$2,$3,$4,now(),$5) RETURNING id, diff_kg`, [feed.feed_id, v.physical, theo, v.note || null, user.id]);
    await saveAttachment(c, file, 'feed_stock_opname', r.rows[0].id, 'stok', user);
    const diff = Number(r.rows[0].diff_kg); const cfg = await config(c);
    await audit(c, user.id, 'STOCK_OPNAME', 'feed_stock', `Opname fisik ${v.physical} kg — teoritis ${theo} kg — selisih ${diff} kg`, r.rows[0].id);
    if (Math.abs(diff) >= +cfg.batas_selisih_opname_kg) {
      await c.query(`INSERT INTO anomaly(rule_code,severity,entity_type,entity_id,title,detail,dedupe_key) VALUES ('FEED_DIFF','WARNING','feed_stock_opname',$1,$2,$3,$4) ON CONFLICT (dedupe_key) DO UPDATE SET status='OPEN', detail=EXCLUDED.detail, detected_at=now()`,
        [r.rows[0].id, `Selisih stok pakan ${Math.abs(diff)} kg dengan catatan transaksi`, `Teoritis ${theo} kg, fisik ${v.physical} kg.`, 'AN-FEED-DIFF']);
      await notify(c, ['OWNER', 'MANAGER'], 'anomaly', `Selisih stok pakan ${Math.abs(diff)} kg`, 'Perlu verifikasi', '/stok');
    }
    return { id: r.rows[0].id, diff };
  },
  async STOCK_ADJUST(c, p, user) {
    need(user, ['OWNER', 'MANAGER']);
    const v = z.object({ qty: z.number(), reason: z.string().min(3) }).parse(p);
    const cy = { id: null };   // stok pakan dihitung tingkat farm
    const feed = (await c.query('SELECT id FROM feed LIMIT 1')).rows[0];
    const r = await c.query(`INSERT INTO feed_transaction(cycle_id,feed_id,type,qty_kg,reason,occurred_at,status,locked,created_by) VALUES ($1,$2,'ADJUSTMENT',$3,$4,now(),'APPROVED',true,$5) RETURNING id`, [cy.id, feed.id, v.qty, v.reason, user.id]);
    await c.query(`UPDATE anomaly SET status='VERIFIED', verified_by=$1, verified_at=now(), verify_note=$2 WHERE dedupe_key='AN-FEED-DIFF' AND status='OPEN'`, [user.id, v.reason]);
    await audit(c, user.id, 'STOCK_ADJUSTMENT', 'feed_stock', `Penyesuaian stok pakan ${v.qty} kg — ${v.reason}`, r.rows[0].id);
    return { id: r.rows[0].id };
  },
  async INVENTORY_IN(c, p, user, file) {
    need(user, ['OWNER', 'ADMIN']);
    /* harga opsional supaya barang non-pakan (peralatan, produk panen) tidak
       dipaksa punya harga. Tapi untuk bahan baku pakan harga WAJIB: tanpa itu
       bahannya tidak bisa dipakai mencampur, karena harga pakan jadi akan
       jadi karangan. Lebih baik ditolak di sini daripada ketahuan nanti saat
       HPP sudah terlanjur salah. */
    const v = z.object({ item: uuid, qty: z.number().positive(), ref: z.string().min(1),
      price: z.number().positive().optional() }).parse(p);
    const it = (await c.query('SELECT name,category,unit FROM inventory WHERE id=$1', [v.item])).rows[0];
    if (!it) throw new ActionError('Item stok tidak ditemukan.');
    if (/bahan baku/i.test(it.category) && !v.price)
      throw new ActionError(`${it.name} adalah bahan baku pakan, jadi harga per ${it.unit} harus diisi. Harga inilah yang dipakai menghitung harga pakan jadi.`);
    const r = await c.query(`INSERT INTO inventory_tx(inventory_id,type,qty,ref_type,note,price_per_unit,occurred_at,created_by)
      VALUES ($1,'IN',$2,'purchase',$3,$4,now(),$5) RETURNING id`, [v.item, v.qty, v.ref, v.price ?? null, user.id]);
    await saveAttachment(c, file, 'inventory_tx', r.rows[0].id, 'nota', user);
    await audit(c, user.id, 'CREATE', 'inventory_tx',
      `Barang masuk ${it.name} +${v.qty} ${it.unit}${v.price ? ` @ ${rp(v.price)}` : ''} — ${v.ref}`, r.rows[0].id);
    return { id: r.rows[0].id };
  },
  /* Melengkapi harga pada nota stok yang dicatat SEBELUM kolom harga ada.
     Bukan mengubah angka: harga yang sudah terisi ditolak database (migrasi
     031), dan jumlah stok tidak disentuh sama sekali. Ini satu-satunya cara
     memperbaiki nota lama tanpa menghapus dan mencatat ulang — yang akan
     melipatgandakan stok dan merusak riwayatnya. */
  async INVENTORY_PRICE_FILL(c, p, user) {
    need(user, ['OWNER', 'ADMIN']);
    const v = z.object({ item: uuid, price: z.number().positive() }).parse(p);
    const it = (await c.query('SELECT name,unit FROM inventory WHERE id=$1', [v.item])).rows[0];
    if (!it) throw new ActionError('Item stok tidak ditemukan.');
    const r = await c.query(`UPDATE inventory_tx SET price_per_unit=$1
       WHERE inventory_id=$2 AND type='IN' AND price_per_unit IS NULL
       RETURNING qty`, [v.price, v.item]);
    if (!r.rowCount)
      throw new ActionError(`Semua nota ${it.name} sudah ada harganya. Harga yang sudah terisi tidak bisa diubah — catat nota koreksi kalau keliru.`);
    const kg = r.rows.reduce((s, x) => s + Number(x.qty), 0);
    await audit(c, user.id, 'CORRECTION', 'inventory_tx',
      `Harga dilengkapi pada ${r.rowCount} nota ${it.name}: ${rp(v.price)}/${it.unit} untuk ${kg} ${it.unit} (nota dicatat sebelum kolom harga ada)`, v.item);
    return { n: r.rowCount, kg, harga: v.price };
  },
  /* ---------------- RESEP CAMPURAN PAKAN ---------------- */
  /* Disimpan sebagai perbandingan (bagian), bukan kilogram tetap, supaya satu
     resep dipakai untuk campuran sebesar apa pun. dicampurAwal memisahkan bahan
     yang diaduk jadi campuran kering dari bahan yang baru masuk saat pemberian
     (di kandang Abdur: nasi aking, karena dibasahi air). */
  async RECIPE_SAVE(c, p, user) {
    need(user, ['OWNER']);
    const v = z.object({
      name: z.string().trim().min(2),
      items: z.array(z.object({
        inventoryId: uuid,
        bagian: z.number().positive(),
        dicampurAwal: z.boolean()
      })).min(2)
    }).parse(p);
    const ids = v.items.map(i => i.inventoryId);
    if (new Set(ids).size !== ids.length) throw new ActionError('Ada bahan yang dimasukkan dua kali.');
    if (!v.items.some(i => i.dicampurAwal))
      throw new ActionError('Minimal satu bahan harus ikut campuran kering — kalau semuanya dicampur saat pemberian, tidak ada yang bisa disimpan di karung.');
    const bahan = (await c.query('SELECT id,name,is_active FROM inventory WHERE id = ANY($1)', [ids])).rows;
    if (bahan.length !== ids.length) throw new ActionError('Ada bahan yang tidak ditemukan di daftar stok.');
    const mati = bahan.filter(b => !b.is_active);
    if (mati.length) throw new ActionError(`Bahan nonaktif tidak bisa dipakai di resep: ${mati.map(b => b.name).join(', ')}.`);
    const farm = (await c.query('SELECT id FROM farm LIMIT 1')).rows[0];
    /* Resep lama dinonaktifkan, bukan diubah. Pencampuran yang sudah terjadi
       menunjuk ke resep yang dipakai saat itu — kalau barisnya ditimpa, riwayat
       pencampuran lama jadi menggambarkan resep yang tidak pernah dipakai. */
    await c.query('UPDATE feed_recipe SET is_active=false, updated_at=now() WHERE farm_id=$1 AND is_active', [farm.id]);
    const r = await c.query('INSERT INTO feed_recipe(farm_id,name,created_by) VALUES ($1,$2,$3) RETURNING id', [farm.id, v.name, user.id]);
    for (const it of v.items)
      await c.query('INSERT INTO feed_recipe_item(recipe_id,inventory_id,bagian,dicampur_awal) VALUES ($1,$2,$3,$4)',
        [r.rows[0].id, it.inventoryId, it.bagian, it.dicampurAwal]);
    const ringkas = v.items.map(i => `${bahan.find(b => b.id === i.inventoryId).name} ${i.bagian}`).join(' · ');
    await audit(c, user.id, 'CREATE', 'feed_recipe', `Resep campuran "${v.name}" disimpan — ${ringkas}`, r.rows[0].id);
    return { id: r.rows[0].id };
  },
  /* ---------------- CAMPUR PAKAN ---------------- */
  /* Mengubah bahan baku jadi campuran kering siap simpan. Satu angka dari
     pengguna (mau bikin berapa kg kering); sisanya dari resep.
     Yang dicatat: bahan berkurang, stok pakan bertambah, dan harga per kg
     DIBEKUKAN di feed_mix — harga bahan berubah terus, dan HPP batch lama tidak
     boleh ikut bergeser setiap kali Abdur beli bekatul dengan harga baru. */
  async FEED_MIX(c, p, user, file) {
    need(user, ['OWNER', 'ADMIN']);
    const v = z.object({ qtyKg: z.number().positive(), note: z.string().trim().max(300).optional() }).parse(p);
    const farm = (await c.query('SELECT id FROM farm LIMIT 1')).rows[0];
    const resep = (await c.query('SELECT id,name FROM feed_recipe WHERE farm_id=$1 AND is_active', [farm.id])).rows[0];
    if (!resep) throw new ActionError('Resep campuran belum diisi. Buka Pengaturan → Resep Campuran dulu.');
    const items = (await c.query(`
      SELECT ri.inventory_id, ri.bagian, ri.dicampur_awal, i.name, i.unit,
             h.harga_rata, COALESCE(s.qty,0) AS stok
        FROM feed_recipe_item ri
        JOIN inventory i ON i.id = ri.inventory_id
        LEFT JOIN v_harga_bahan h ON h.inventory_id = ri.inventory_id
        LEFT JOIN v_inventory_stock s ON s.inventory_id = ri.inventory_id
       WHERE ri.recipe_id = $1 ORDER BY i.name`, [resep.id])).rows;
    const kering = items.filter(i => i.dicampur_awal);
    const totalBagianKering = kering.reduce((s, i) => s + Number(i.bagian), 0);
    if (!(totalBagianKering > 0)) throw new ActionError('Resep tidak punya bahan campuran kering.');

    /* Kebutuhan tiap bahan, lalu DUA penjagaan sebelum satu pun baris ditulis:
       harga harus diketahui, dan stok harus cukup. Dikumpulkan dulu semuanya
       supaya pesannya menyebut seluruh masalahnya sekaligus — bukan satu per
       satu yang memaksa Bapak mencoba berkali-kali. */
    const pakai = kering.map(i => ({
      ...i, butuh: Math.round(v.qtyKg * Number(i.bagian) / totalBagianKering * 1000) / 1000
    }));
    const tanpaHarga = pakai.filter(i => i.harga_rata == null);
    if (tanpaHarga.length)
      throw new ActionError(`Harga belum diketahui untuk: ${tanpaHarga.map(i => i.name).join(', ')}. Catat dulu nota pembelian bahan itu lengkap dengan harganya, supaya harga pakan jadi tidak dikarang.`);
    const kurang = pakai.filter(i => Number(i.stok) < i.butuh);
    if (kurang.length)
      throw new ActionError('Stok bahan tidak cukup — ' + kurang
        .map(i => `${i.name} butuh ${i.butuh} ${i.unit}, ada ${Number(i.stok)} ${i.unit}`).join('; ') + '.');

    const totalRp = pakai.reduce((s, i) => s + i.butuh * Number(i.harga_rata), 0);
    const hargaKg = Math.round(totalRp / v.qtyKg * 100) / 100;

    /* Pakan jadi masuk sebagai PEMBELIAN pakan jenis GROWER: jalur yang sama
       dengan pakan yang dibeli jadi, supaya stok pakan, biaya batch, dan FCR
       tidak perlu tahu pakan itu dicampur sendiri atau dibeli. */
    const feed = (await c.query(`SELECT id FROM feed WHERE type='GROWER' AND is_active ORDER BY name LIMIT 1`)).rows[0];
    if (!feed) throw new ActionError('Jenis pakan GROWER belum ada di master data.');
    const ftx = await c.query(`
      INSERT INTO feed_transaction(cycle_id,barn_id,feed_id,type,qty_kg,price_per_kg,vendor,ref_no,status,occurred_at,created_by)
      VALUES (NULL,NULL,$1,'PURCHASE',$2,$3,'Campur sendiri',$4,'APPROVED',now(),$5) RETURNING id`,
      [feed.id, v.qtyKg, hargaKg, 'MIX-' + Date.now().toString(36).toUpperCase(), user.id]);

    const mix = await c.query(`
      INSERT INTO feed_mix(farm_id,recipe_id,qty_kg,total_rp,harga_per_kg,feed_tx_id,note,created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [farm.id, resep.id, v.qtyKg, Math.round(totalRp), hargaKg, ftx.rows[0].id, v.note || null, user.id]);

    for (const i of pakai) {
      await c.query(`INSERT INTO inventory_tx(inventory_id,type,qty,ref_type,ref_id,note,occurred_at,created_by)
        VALUES ($1,'OUT',$2,'feed_mix',$3,$4,now(),$5)`,
        [i.inventory_id, -i.butuh, mix.rows[0].id, `Campur pakan ${v.qtyKg} kg`, user.id]);
      await c.query(`INSERT INTO feed_mix_item(mix_id,inventory_id,qty,harga_satuan) VALUES ($1,$2,$3,$4)`,
        [mix.rows[0].id, i.inventory_id, i.butuh, i.harga_rata]);
    }
    await saveAttachment(c, file, 'feed_mix', mix.rows[0].id, 'bukti', user);
    await audit(c, user.id, 'CREATE', 'feed_mix',
      `Campur pakan ${v.qtyKg} kg @ ${rp(hargaKg)}/kg (${rp(Math.round(totalRp))}) — ${pakai.map(i => `${i.name} ${i.butuh}`).join(', ')}`,
      mix.rows[0].id);
    return { id: mix.rows[0].id, hargaKg, totalRp: Math.round(totalRp), pakai: pakai.map(i => ({ nama: i.name, qty: i.butuh, unit: i.unit })) };
  },
  async ORDER_CREATE(c, p, user) {
    need(user, ['OWNER', 'ADMIN', 'MANAGER']);
    const v = z.object({ customer: z.string(), customerName: z.string().optional(), customerPhone: z.string().optional(), product: uuid, qty: z.number().int().positive(), weight: z.number().positive().nullable().optional(), priceKg: z.number().positive(), pickup: z.string().optional(), pay: z.string().optional(), barn: z.string().optional() }).parse(p);
    const prod = (await c.query('SELECT * FROM product WHERE id=$1', [v.product])).rows[0]; if (!prod) throw new ActionError('Produk tidak ditemukan.');
    let cust = v.customer;
    if (cust === 'NEW') cust = (await c.query(`INSERT INTO customer(name,phone,type) VALUES ($1,$2,'Retail') RETURNING id`, [v.customerName || 'Customer Baru', v.customerPhone || '-'])).rows[0].id;
    const cfg = await config(c); const est = (v.weight || v.qty * Number(prod.avg_weight_kg)) * v.priceKg; const big = est > +cfg.ambang_approval_rp;
    const stock = prod.stock_source === 'POPULATION' ? Number((await c.query(`SELECT COALESCE(SUM(population),0) s FROM v_population_cycle vp JOIN cycle cy ON cy.id=vp.cycle_id WHERE cy.status='ACTIVE'`)).rows[0].s) : Number((await c.query('SELECT qty FROM v_inventory_stock WHERE inventory_id=$1', [prod.inventory_id])).rows[0]?.qty || 0);
    if (stock < v.qty) throw new ActionError(`Stok ${prod.name} tidak cukup (${stock} ekor).`);
    const code = 'ORD-' + String((await c.query("SELECT nextval('order_code_seq') n")).rows[0].n).padStart(4, '0');
    // Jual dari populasi: ambil batch tertua yang masih berisi (paling dekat panen)
    const cy = prod.stock_source === 'POPULATION' ? await anyActiveCycle(c) : null;
    if (prod.stock_source === 'POPULATION' && !cy) throw new ActionError('Belum ada batch berjalan, jadi belum ada ternak untuk dijual.');
    const barn = cy ? (await c.query(`SELECT barn_id FROM v_population WHERE cycle_id=$1 ORDER BY population DESC LIMIT 1`, [cy.id])).rows[0].barn_id : null;
    const o = await c.query(`INSERT INTO "order"(code,customer_id,source,status,payment_status,pickup_date,total_est,created_by) VALUES ($1,$2,'ADMIN',$3,$4,$5,$6,$7) RETURNING id`,
      [code, cust, big ? 'PENDING_APPROVAL' : 'CONFIRMED', v.pay === 'PAID' ? 'PAID' : v.pay === 'DP' ? 'DP' : 'UNPAID', v.pickup || null, est, user.id]);
    await c.query(`INSERT INTO order_item(order_id,product_id,cycle_id,barn_id,qty,weight_kg,price_per_kg) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [o.rows[0].id, prod.id, cy?.id || null, barn, v.qty, v.weight || null, v.priceKg]);
    // Manager tetap diberi tahu ada order menunggu persetujuannya, tapi tanpa
    // nominalnya. Nominal hanya ke peran keuangan.
    if (big) {
      await approvalRow(c, 'order', o.rows[0].id, user, 'OWNER');
      await notify(c, ['OWNER', 'ADMIN'], 'approval_pending', `Order ${code} menunggu approval`, rp(est), '/persetujuan');
      await notify(c, ['MANAGER'], 'approval_pending', `Order ${code} menunggu approval`, `${v.qty} ekor ${prod.name}`, '/persetujuan');
    }
    else await c.query('SELECT fn_order_apply_stock($1,$2)', [o.rows[0].id, user.id]);
    await audit(c, user.id, 'CREATE', 'order', `Order ${code} — ${v.qty} ekor ${prod.name} — ${rp(est)}${big ? ' (menunggu approval)' : ' — stok berkurang ' + v.qty + ' ekor'}`, o.rows[0].id);
    return { code, pending: big };
  },
  async ORDER_STATUS(c, p, user) {
    need(user, ['OWNER', 'ADMIN', 'MANAGER']);
    const v = z.object({ id: z.string(), status: z.enum(['CONFIRMED', 'PAID', 'PREPARING', 'READY', 'DELIVERED', 'CANCELLED']), weight: z.number().positive().optional() }).parse(p);
    const o = (await c.query(`SELECT * FROM "order" WHERE code=$1 OR id::text=$1`, [v.id])).rows[0]; if (!o) throw new ActionError('Order tidak ditemukan.');
    /* Jalur alternatif ditutup: tanpa ini, order yang sedang menunggu approval
       bisa langsung di-CONFIRMED lewat sini oleh siapa pun yang boleh mengubah
       status order — termasuk Manager — sehingga persetujuan keuangannya
       terlewat sama sekali. Membatalkan order tetap boleh. */
    if (o.status === 'PENDING_APPROVAL' && v.status !== 'CANCELLED' && !['OWNER', 'ADMIN'].includes(user.role)) {
      deny('Order ini menunggu persetujuan Owner atau Admin. Statusnya belum boleh diubah.');
    }
    const sets = [`status='${v.status}'`];
    if (v.status === 'PAID') sets.push(`payment_status='PAID'`);
    if (v.status === 'DELIVERED') sets.push(`shipping_status='DELIVERED'`);
    if (v.status === 'CONFIRMED') sets.push(`decided_by='${user.id}'`, `decided_at=now()`);
    await c.query(`UPDATE "order" SET ${sets.join(',')} WHERE id=$1`, [o.id]);
    if (v.weight) { await c.query('UPDATE order_item SET weight_kg=$1 WHERE order_id=$2', [v.weight, o.id]); await c.query('UPDATE "order" SET total_final=(SELECT SUM(weight_kg*price_per_kg) FROM order_item WHERE order_id=$1) WHERE id=$1', [o.id]); }
    if (v.status === 'CONFIRMED') await c.query('SELECT fn_order_apply_stock($1,$2)', [o.id, user.id]);
    if (v.status === 'PAID') await c.query(`INSERT INTO sale(order_id,amount,method,paid_at,created_by) VALUES ($1,$2,'transfer',now(),$3)`, [o.id, o.total_final || o.total_est, user.id]);
    await audit(c, user.id, 'UPDATE', 'order', `Order ${o.code}: ${o.status} → ${v.status}`, o.id, { status: o.status }, { status: v.status });
    return {};
  },

  /* ---------------- SIKLUS ---------------- */
  async CYCLE_CREATE(c, p, user) {
    need(user, ['OWNER', 'MANAGER']);
    const v = z.object({
      dodDate: z.string().min(8),
      dodPrice: z.number().nonnegative(),
      breed: z.string().trim().min(2).optional(),
      // Target milik batch ini, diketik pemilik. Tidak ada angka bawaan.
      targetDays: z.number({ invalid_type_error: 'Isi target panen (hari).' }).int().positive().max(200),
      targetBobotMin: z.number({ invalid_type_error: 'Isi target bobot panen (kg).' }).positive().max(20),
      targetBobotMax: z.number().positive().max(20).optional(),
      // Bobot DOD saat datang. Boleh kosong kalau tidak ditimbang.
      bobotDodKg: z.number().nonnegative().max(5).optional(),
      targetMortPct: z.number().nonnegative().max(100).optional(),
      jatah: skemaJatah.optional(),
      /* Asal DOD — nama penetasan/penjual. Boleh dikosongkan; yang dikosongkan
         disimpan NULL, bukan string kosong, supaya tidak muncul sebagai
         "penjual tanpa nama" di rekap v_asal_dod. */
      asalDod: z.string().trim().max(120).optional(),
      // Bentuk sederhana untuk pola batch bergilir: satu batch, satu kandang.
      barn: z.string().min(1).optional(),
      qty: z.number().int().positive().optional(),
      // Bentuk lama: satu siklus dibagi ke beberapa kandang. Tetap didukung.
      barns: z.array(z.object({ code: z.string().min(1), qty: z.number().int().positive() })).optional()
    }).parse(p);
    if (v.barn && v.qty) v.barns = [{ code: v.barn, qty: v.qty }];
    if (!v.barns || !v.barns.length) throw new ActionError('Isi jumlah DOD dan pilih kandangnya.');

    const farm = (await c.query('SELECT id FROM farm LIMIT 1')).rows[0];
    if (!farm) throw new ActionError('Data farm belum ada.');

    // satu siklus aktif pada satu waktu per kandang
    const busy = (await c.query(`
      SELECT b.name FROM barn b
      JOIN v_population v ON v.barn_id=b.id
      JOIN cycle cy ON cy.id=v.cycle_id AND cy.status='ACTIVE'
      WHERE b.code = ANY($1) GROUP BY b.name HAVING SUM(v.population) > 0`, [v.barns.map(x => x.code.toUpperCase())])).rows;
    if (busy.length) throw new ActionError(`Masih ada ternak di ${busy.map(r => r.name).join(', ')}. Kosongkan dulu sebelum memulai siklus baru.`);

    const n = +(await c.query('SELECT count(*) n FROM cycle WHERE farm_id=$1', [farm.id])).rows[0].n;
    const code = '#' + String(n + 1).padStart(3, '0');
    // Kurva target batch ini dibangun dari angka yang pemilik ketik sendiri:
    // titik awal bobot DOD (kalau ditimbang), titik akhir target panen.
    const bobotDod = v.bobotDodKg && v.bobotDodKg > 0 ? v.bobotDodKg : null;
    const bobotMax = v.targetBobotMax && v.targetBobotMax > 0 ? v.targetBobotMax : v.targetBobotMin;
    if (bobotMax < v.targetBobotMin) throw new ActionError('Target bobot maksimum tidak boleh lebih kecil dari minimum.');
    if (bobotDod != null && bobotDod >= v.targetBobotMin) throw new ActionError('Bobot DOD harus lebih kecil dari target bobot panen.');
    const curve = bobotDod != null ? [[1, bobotDod], [v.targetDays, v.targetBobotMin]] : [[v.targetDays, v.targetBobotMin]];
    // Target mortalitas memang tingkat farm (jarang berubah), jadi kalau tidak
    // diketik di form, dipakai angka farm dari Pengaturan.
    const mortFarm = +((await c.query(`SELECT value FROM master_config WHERE key='target_mortalitas_pct'`)).rows[0]?.value || 0);
    /* Dibedakan: angka yang DIISI pengguna vs yang disalin dari target farm.
       Lihat migrasi 025 — tanpa pembedaan ini, target kandang tidak akan
       pernah terpakai karena tiap batch selalu membawa salinan target farm. */
    const targetMortManual = v.targetMortPct != null;
    const targetMort = v.targetMortPct ?? (mortFarm || null);
    if (targetMort == null) throw new ActionError('Target mortalitas belum diatur. Isi di Pengaturan \u2192 Master Data.');
    const qty = v.barns.reduce((a, x) => a + x.qty, 0);

    const asalDod = v.asalDod && v.asalDod.length ? v.asalDod : null;

    const cy = (await c.query(`INSERT INTO cycle(farm_id,code,breed,dod_date,dod_qty,dod_price,target_curve,target_days,status,stage,locked,created_by,dod_weight_kg,target_weight_min,target_weight_max,target_mort_pct,target_mort_manual,dod_source)
      VALUES ($1,$2,COALESCE($3,'Bebek Peking'),$4,$5,$6,$7,$8,'ACTIVE','DOD_IN',true,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
      [farm.id, code, v.breed || null, v.dodDate, qty, v.dodPrice, JSON.stringify(curve), v.targetDays, user.id, bobotDod, v.targetBobotMin, bobotMax, targetMort, targetMortManual, asalDod])).rows[0].id;
    if (v.jatah) await c.query('UPDATE cycle SET feed_plan=$1 WHERE id=$2', [JSON.stringify(jadiPlan(v.jatah)), cy]);

    for (const b of v.barns) {
      const bar = (await c.query('SELECT id,name,capacity FROM barn WHERE code=$1 AND is_active', [b.code.toUpperCase()])).rows[0];
      if (!bar) throw new ActionError(`Kandang ${b.code} tidak ditemukan atau nonaktif.`);
      if (b.qty > bar.capacity) throw new ActionError(`${bar.name} hanya muat ${bar.capacity} ekor, diisi ${b.qty}.`);
      await c.query(`INSERT INTO population_tx(cycle_id,barn_id,type,qty,ref_type,ref_id,occurred_at,created_by)
        VALUES ($1,$2,'DOD_IN',$3,'cycle',$1,$4,$5)`, [cy, bar.id, b.qty, v.dodDate, user.id]);
    }
    await audit(c, user.id, 'CREATE', 'cycle', `Siklus ${code} dimulai \u2014 ${qty} ekor DOD @ ${v.dodPrice}, ${v.barns.length} kandang${asalDod ? `, asal DOD ${asalDod}` : ''}`, cy, null, { code, qty, dodPrice: v.dodPrice, asalDod });
    return { id: cy, code };
  },

  /* Pindah batch antar kandang — brooding (hari 1-10) ke pembesaran (hari 11+).
   * Populasi tidak berubah, hanya tempatnya. Batch-nya tetap sama, jadi umur,
   * pakan, dan riwayatnya ikut pindah tanpa terputus. */
  async BATCH_MOVE(c, p, user) {
    need(user, ['OWNER', 'MANAGER']);
    const v = z.object({
      from: z.string().min(1),
      to: z.string().min(1),
      qty: z.number().int().positive().optional(),
      note: z.string().trim().optional()
    }).parse(p);
    if (v.from.toUpperCase() === v.to.toUpperCase()) throw new ActionError('Kandang asal dan tujuan sama.');

    const from = await barnId(c, v.from, user);
    const to = await barnId(c, v.to, user);
    const cy = await cycleOfBarn(c, from, v.from);

    const ada = (await c.query('SELECT population FROM v_population WHERE cycle_id=$1 AND barn_id=$2', [cy.id, from])).rows[0]?.population || 0;
    const qty = v.qty || Number(ada);
    if (qty > ada) throw new ActionError(`Hanya ada ${ada} ekor di kandang asal, tidak bisa memindahkan ${qty}.`);

    const bt = (await c.query('SELECT name, capacity FROM barn WHERE id=$1', [to])).rows[0];
    const isiTujuan = (await c.query(`SELECT COALESCE(SUM(v.population),0) n FROM v_population v
      JOIN cycle cy ON cy.id=v.cycle_id AND cy.status='ACTIVE' WHERE v.barn_id=$1`, [to])).rows[0].n;
    const lain = (await c.query(`SELECT cy.code FROM v_population v
      JOIN cycle cy ON cy.id=v.cycle_id AND cy.status='ACTIVE'
      WHERE v.barn_id=$1 AND v.population > 0 AND cy.id <> $2 LIMIT 1`, [to, cy.id])).rows[0];
    if (lain) throw new ActionError(`${bt.name} sedang dipakai batch ${lain.code}. Satu kandang hanya untuk satu batch — umur yang tercampur bikin penyakit menular dari yang tua ke yang muda.`);
    if (Number(isiTujuan) + qty > bt.capacity) throw new ActionError(`${bt.name} hanya muat ${bt.capacity} ekor, sudah ada ${isiTujuan}, mau ditambah ${qty}.`);

    await c.query(`INSERT INTO population_tx(cycle_id,barn_id,type,qty,ref_type,ref_id,occurred_at,created_by)
      VALUES ($1,$2,'TRANSFER_OUT',$3,'transfer',$1,now(),$4)`, [cy.id, from, -qty, user.id]);
    await c.query(`INSERT INTO population_tx(cycle_id,barn_id,type,qty,ref_type,ref_id,occurred_at,created_by)
      VALUES ($1,$2,'TRANSFER_IN',$3,'transfer',$1,now(),$4)`, [cy.id, to, qty, user.id]);

    const bf = (await c.query('SELECT name FROM barn WHERE id=$1', [from])).rows[0];
    const sisa = (await c.query('SELECT COALESCE(population,0) n FROM v_population WHERE cycle_id=$1 AND barn_id=$2', [cy.id, from])).rows[0]?.n || 0;
    await audit(c, user.id, 'UPDATE', 'cycle',
      `Batch ${cy.code} dipindah ${qty} ekor dari ${bf.name} ke ${bt.name}${Number(sisa) > 0 ? ` — sisa ${sisa} ekor di ${bf.name}` : ''}${v.note ? ` — ${v.note}` : ''}`, cy.id);
    return { code: cy.code, qty, dari: bf.name, ke: bt.name, sisa: Number(sisa) };
  },

  /* ---------------- PANEN & TUTUP SIKLUS ---------------- */
  async HARVEST(c, p, user, file) {
    need(user, ['OWNER', 'MANAGER']);
    const v = z.object({
      barn: z.string(),
      qty: z.number().int().positive().max(100000).optional(),
      weightKg: z.number().positive().max(200000).optional(),
      // Rincian tiap timbangan (per 10/15 ekor). Kalau diisi, total dihitung dari sini.
      timbangan: z.array(z.object({ ekor: z.number().int().positive().max(1000), kg: z.number().positive().max(5000) })).min(1).max(300).optional(),
      pricePerKg: z.number().positive(),
      customer: z.string().optional(),
      customerName: z.string().trim().optional(),
      customerPhone: z.string().trim().optional(),
      pay: z.enum(['UNPAID', 'DP', 'PAID']).optional(),
      note: z.string().trim().optional()
    }).parse(p);
    if (v.timbangan) {
      v.qty = v.timbangan.reduce((a, t) => a + t.ekor, 0);
      v.weightKg = Math.round(v.timbangan.reduce((a, t) => a + t.kg, 0) * 1000) / 1000;
    }
    if (!v.qty || !v.weightKg) throw new ActionError('Isi timbangan panen: jumlah ekor dan beratnya.');
    await requirePhoto(c, file);

    const b = await barnId(c, v.barn, user);
    const cy = await cycleOfBarn(c, b, v.barn);
    const pop = (await c.query('SELECT population FROM v_population WHERE cycle_id=$1 AND barn_id=$2', [cy.id, b])).rows[0]?.population || 0;
    if (v.qty > pop) throw new ActionError(`Jumlah panen (${v.qty} ekor) melebihi populasi kandang ${v.barn} (${pop} ekor).`);

    // Rata-rata di bawah 0,5 kg/ekor hampir pasti salah ketik (kg vs gram)
    const avg = v.weightKg / v.qty;
    if (avg < 0.5 || avg > 8) throw new ActionError(`Rata-rata ${avg.toFixed(2)} kg/ekor tidak wajar. Periksa jumlah ekor dan total kilogram.`);

    const farm = (await c.query('SELECT id FROM farm LIMIT 1')).rows[0];
    // Panen butuh satu produk LIVE sebagai acuan; kalau belum ada, dibuat sekali (belum tayang di web)
    let prod = (await c.query(`SELECT id FROM product WHERE type='LIVE' ORDER BY is_published DESC, name LIMIT 1`)).rows[0];
    if (!prod) {
      prod = (await c.query(`INSERT INTO product(farm_id,name,type,price_per_kg,min_order,avg_weight_kg,stock_source,is_published)
        VALUES ($1,'Bebek Peking Hidup','LIVE',$2,1,$3,'POPULATION',false) RETURNING id`,
        [farm.id, v.pricePerKg, avg.toFixed(3)])).rows[0];
      await audit(c, user.id, 'CREATE', 'product', `Produk "Bebek Peking Hidup" dibuat otomatis untuk mencatat panen (belum tayang di website)`, prod.id);
    }

    let cust = v.customer;
    if (!cust || cust === 'NEW') {
      cust = (await c.query(`INSERT INTO customer(name,phone,type) VALUES ($1,$2,'Pengepul') RETURNING id`,
        [v.customerName || 'Pengepul', v.customerPhone || '-'])).rows[0].id;
    }

    const total = v.weightKg * v.pricePerKg;
    const paid = v.pay === 'PAID';
    const code = 'PNN-' + String((await c.query("SELECT nextval('order_code_seq') n")).rows[0].n).padStart(4, '0');

    // stock_applied=true: ledger ditulis di bawah sebagai HARVEST, bukan lewat fn_order_apply_stock
    const o = (await c.query(`INSERT INTO "order"(code,customer_id,source,status,payment_status,note,total_est,total_final,stock_applied,created_by,decided_by,decided_at)
      VALUES ($1,$2,'PANEN',$3,$4,$5,$6,$6,true,$7,$7,now()) RETURNING id`,
      [code, cust, paid ? 'PAID' : 'CONFIRMED', paid ? 'PAID' : v.pay === 'DP' ? 'DP' : 'UNPAID', v.note || null, total, user.id])).rows[0];

    const it = (await c.query(`INSERT INTO order_item(order_id,product_id,cycle_id,barn_id,qty,weight_kg,price_per_kg,timbangan)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [o.id, prod.id, cy.id, b, v.qty, v.weightKg, v.pricePerKg, v.timbangan ? JSON.stringify(v.timbangan) : null])).rows[0];

    await c.query(`INSERT INTO population_tx(cycle_id,barn_id,type,qty,ref_type,ref_id,occurred_at,created_by)
      VALUES ($1,$2,'HARVEST',$3,'order_item',$4,now(),$5)`, [cy.id, b, -v.qty, it.id, user.id]);

    if (paid) await c.query(`INSERT INTO sale(order_id,amount,method,paid_at,created_by) VALUES ($1,$2,'panen',now(),$3)`, [o.id, total, user.id]);
    if (cy.stage !== 'HARVEST') await c.query(`UPDATE cycle SET stage='HARVEST', updated_by=$1, updated_at=now() WHERE id=$2`, [user.id, cy.id]);

    const photo = await saveAttachment(c, file, 'order', o.id, 'panen', user);
    const left = (await c.query('SELECT COALESCE(population,0) n FROM v_population_cycle WHERE cycle_id=$1', [cy.id])).rows[0]?.n || 0;
    await audit(c, user.id, 'CREATE', 'order',
      `Panen ${code} — ${v.qty} ekor, ${v.weightKg} kg (rata-rata ${avg.toFixed(2)} kg/ekor) @ ${rp(v.pricePerKg)}/kg = ${rp(total)} — Kandang ${v.barn}, sisa ${left} ekor`, o.id);
    await notify(c, ['OWNER'], 'harvest', `Panen ${v.qty} ekor dari Kandang ${v.barn}`, `${v.weightKg} kg — ${rp(total)}, sisa ${left} ekor`, '/penjualan');
    return { code, total, avg: +avg.toFixed(3), remaining: left, photo, batch: cy.code };
  },

  /* Ubah target batch yang sedang berjalan. Jumlah/harga/tanggal DOD tetap terkunci. */
  /* Harga patokan pakan per batch (migrasi 038). Beberapa batch sekaligus,
     karena Abdur biasanya memakai satu angka untuk semua yang sedang jalan. */
  async HARGA_PATOKAN_PAKAN(c, p, user) {
    need(user, ['OWNER', 'ADMIN']);
    const v = z.object({ batches: z.array(z.object({ code: z.string().min(1),
      harga: z.number().positive('Harga harus lebih dari 0.').max(1000000, 'Harga per kg terlalu besar. Periksa lagi angkanya.').nullable() })).min(1).max(100) }).parse(p);
    let berubah = 0;
    for (const b of v.batches) {
      const cy = (await c.query(`SELECT id, code, harga_patokan_pakan FROM cycle WHERE code=$1 AND status='ACTIVE' FOR UPDATE`, [b.code])).rows[0];
      if (!cy) throw new ActionError(`Batch ${b.code} tidak ditemukan atau sudah ditutup.`);
      const lama = cy.harga_patokan_pakan == null ? null : +cy.harga_patokan_pakan;
      if (lama === b.harga) continue;
      await c.query('UPDATE cycle SET harga_patokan_pakan=$1, updated_by=$2, updated_at=now() WHERE id=$3', [b.harga, user.id, cy.id]);
      const t = x => x == null ? 'kosong' : `Rp ${x.toLocaleString('id-ID')}`;
      await audit(c, user.id, 'UPDATE', 'cycle', `Harga patokan pakan batch ${cy.code} diubah — ${t(lama)} → ${t(b.harga)} per kg`, cy.id);
      berubah++;
    }
    return { berubah };
  },
  async CYCLE_TARGET(c, p, user) {
    need(user, ['OWNER', 'MANAGER']);
    const v = z.object({ code: z.string().min(1), targetDays: z.number().int().positive().max(200), targetBobotMin: z.number().positive().max(20), bobotDodKg: z.number().nonnegative().max(5).optional(),
      /* targetMati: null berarti "ikut target kandang/farm" (manual dicabut). */
      targetMati: z.number().positive().max(100).nullish(), jatah: skemaJatah.optional() }).parse(p);
    const cy = (await c.query(`SELECT * FROM cycle WHERE code=$1 AND status='ACTIVE'`, [v.code])).rows[0];
    if (!cy) throw new ActionError('Batch tidak ditemukan atau sudah ditutup.');
    const dodLama = cy.dod_weight_kg != null && +cy.dod_weight_kg > 0 ? +cy.dod_weight_kg : null;
    const dod = v.bobotDodKg === undefined ? dodLama : (v.bobotDodKg > 0 ? v.bobotDodKg : null);
    if (dod != null && dod >= v.targetBobotMin) throw new ActionError('Bobot DOD harus lebih kecil dari target bobot panen.');
    const curve = dod != null ? [[1, dod], [v.targetDays, v.targetBobotMin]] : [[v.targetDays, v.targetBobotMin]];
    await c.query(`UPDATE cycle SET target_days=$1, target_weight_min=$2, target_weight_max=$2, dod_weight_kg=$3, target_curve=$4, updated_by=$5, updated_at=now() WHERE id=$6`,
      [v.targetDays, v.targetBobotMin, dod, JSON.stringify(curve), user.id, cy.id]);
    if (v.targetMati !== undefined) {
      if (v.targetMati == null) {
        /* Dicabut: angkanya ditinggal apa adanya sebagai catatan, tapi tidak
           lagi dianggap pilihan sadar, jadi target kandang/farm yang dipakai. */
        await c.query(`UPDATE cycle SET target_mort_manual=false, updated_by=$1, updated_at=now() WHERE id=$2`, [user.id, cy.id]);
      } else {
        await c.query(`UPDATE cycle SET target_mort_pct=$1, target_mort_manual=true, updated_by=$2, updated_at=now() WHERE id=$3`, [v.targetMati, user.id, cy.id]);
      }
      const lama = cy.target_mort_manual ? `${+cy.target_mort_pct}%` : 'ikut kandang/farm';
      const baru = v.targetMati == null ? 'ikut kandang/farm' : `${v.targetMati}%`;
      if (lama !== baru) await audit(c, user.id, 'UPDATE', 'cycle', `Target mortalitas batch ${cy.code} diubah — ${lama} → ${baru}`, cy.id);
    }
    await audit(c, user.id, 'UPDATE', 'cycle', `Target batch ${cy.code} diubah — panen ${cy.target_days} → ${v.targetDays} hari; bobot ${+cy.target_weight_min} → ${v.targetBobotMin} kg; bobot DOD ${dodLama ?? 'kosong'} → ${dod ?? 'kosong'} kg`, cy.id);
    if (v.jatah) {
      await c.query('UPDATE cycle SET feed_plan=$1, updated_by=$2, updated_at=now() WHERE id=$3', [JSON.stringify(jadiPlan(v.jatah)), user.id, cy.id]);
      await audit(c, user.id, 'UPDATE', 'cycle', `Jatah pakan batch ${cy.code} diubah — ${v.jatah.join(' / ')} g/ekor/hari`, cy.id);
    }
    return { code: cy.code };
  },

  /* Memperbaiki tanggal DOD yang salah ketik.
   *
   * Tanggal DOD menentukan umur bebek, jatah pakan harian, perkiraan panen,
   * dan pembebanan biaya per ekor-hari — karena itu dikunci. Tapi salah ketik
   * di hari pertama itu wajar, dan satu-satunya jalan keluar sebelum ini
   * adalah menutup batch lalu membuat batch baru, yang meninggalkan batch
   * tertutup palsu dengan rugi sebesar modal DOD.
   *
   * Jendelanya sengaja sempit: hanya selama batch belum punya catatan apa
   * pun selain DOD masuk. Begitu pakan pertama tercatat, pintunya tertutup
   * dan tanggalnya terkunci lagi. Lihat migrasi 032. */
  async CYCLE_DOD_DATE(c, p, user) {
    need(user, ['OWNER', 'MANAGER']);
    const v = z.object({
      code: z.string().min(1),
      dodDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal DOD harus berbentuk YYYY-MM-DD.')
    }).parse(p);

    /* Tanggalnya diambil sebagai teks lewat to_char, bukan lewat objek Date:
       kolom date yang dibungkus Date lalu di-toISOString bisa mundur sehari
       kalau zona waktu server beda dengan zona waktu farm. */
    const cy = (await c.query(`SELECT *, to_char(dod_date,'YYYY-MM-DD') AS dod_iso FROM cycle WHERE code=$1 AND status='ACTIVE'`, [v.code])).rows[0];
    if (!cy) throw new ActionError('Batch tidak ditemukan atau sudah ditutup.');

    const lama = cy.dod_iso;
    if (lama === v.dodDate) throw new ActionError('Tanggal DOD-nya sama dengan yang sudah tercatat.');

    /* Hari ini menurut kalender farm, bukan menurut jam server. */
    const zona = (await c.query(`SELECT value FROM master_config WHERE key='zona_waktu'`)).rows[0];
    const tz = (() => { try { return JSON.parse(zona && zona.value); } catch (_) { return null; } })() || 'Asia/Jakarta';
    const hariIni = (await c.query(`SELECT to_char((now() AT TIME ZONE $1)::date,'YYYY-MM-DD') d`, [tz])).rows[0].d;
    if (v.dodDate > hariIni) throw new ActionError('Tanggal DOD tidak boleh di masa depan.');
    const setahunLalu = (await c.query(`SELECT to_char((now() AT TIME ZONE $1)::date - 365,'YYYY-MM-DD') d`, [tz])).rows[0].d;
    if (v.dodDate < setahunLalu) throw new ActionError('Tanggal DOD lebih dari setahun ke belakang. Periksa lagi tanggalnya.');

    /* Jendelanya ditutup oleh catatan yang angkanya sudah terlanjur dihitung
       dari tanggal lama. Diperiksa satu per satu supaya pesannya menyebut
       apa yang menghalangi, bukan sekadar "tidak bisa". */
    const ada = async (sql, args) => +(await c.query(sql, args)).rows[0].n > 0;
    if (await ada(`SELECT COUNT(*) n FROM feed_transaction WHERE cycle_id=$1 AND deleted_at IS NULL`, [cy.id]))
      throw new ActionError(`Batch ${cy.code} sudah punya catatan pakan, jadi tanggal DOD-nya terkunci. Jatah harian dan FCR sudah dihitung dari tanggal yang lama.`);
    if (await ada(`SELECT COUNT(*) n FROM weight_record WHERE cycle_id=$1 AND deleted_at IS NULL`, [cy.id]))
      throw new ActionError(`Batch ${cy.code} sudah pernah ditimbang, jadi tanggal DOD-nya terkunci. Umur pada tiap timbangan sudah terlanjur tercatat.`);
    if (await ada(`SELECT COUNT(*) n FROM population_tx WHERE cycle_id=$1 AND type <> 'DOD_IN'`, [cy.id]))
      throw new ActionError(`Batch ${cy.code} sudah ada perubahan populasi — kematian, pindah kandang, atau panen. Tanggal DOD-nya terkunci.`);

    /* Penanda ini yang dibaca trigger pengunci di database. Lokal transaksi,
       jadi mati sendiri begitu action ini selesai. */
    await c.query(`SELECT set_config('pf.ubah_dod', $1, true)`, [cy.id]);
    await c.query(`UPDATE cycle SET dod_date=$1, updated_by=$2, updated_at=now() WHERE id=$3`, [v.dodDate, user.id, cy.id]);
    /* Baris DOD di ledger populasi ikut digeser. Kalau tidak, populasi pada
       hari-hari di antara tanggal lama dan baru terbaca nol. */
    await c.query(`UPDATE population_tx SET occurred_at=$1 WHERE cycle_id=$2 AND type='DOD_IN'`, [v.dodDate, cy.id]);
    await c.query(`SELECT set_config('pf.ubah_dod', '', true)`);

    await audit(c, user.id, 'UPDATE', 'cycle', `Tanggal DOD batch ${cy.code} diperbaiki — ${lama} → ${v.dodDate}`, cy.id,
      null, { code: cy.code, dari: lama, ke: v.dodDate });
    return { code: cy.code, dari: lama, ke: v.dodDate };
  },

  /* Memperbaiki JUMLAH DOD yang salah ketik. Jendelanya sama sempitnya
   * dengan ubah tanggal: hanya selagi batch belum punya catatan apa pun.
   * Harga DOD tidak ikut — itu uang yang sudah keluar dan ada notanya.
   * Lihat migrasi 035. */
  async CYCLE_DOD_QTY(c, p, user) {
    need(user, ['OWNER', 'MANAGER']);
    const v = z.object({
      code: z.string().min(1),
      /* Bentuk sederhana: satu batch satu kandang. Bentuk panjang dipakai
         kalau batch-nya dibagi ke beberapa kandang sejak awal. */
      qty: z.number().int().positive().max(100000).optional(),
      barns: z.array(z.object({ code: z.string().min(1), qty: z.number().int().positive().max(100000) })).optional(),
      alasan: z.string().trim().min(5, 'Tulis alasannya, minimal 5 huruf.').max(300)
    }).parse(p);

    const cy = (await c.query(`SELECT * FROM cycle WHERE code=$1 AND status='ACTIVE'`, [v.code])).rows[0];
    if (!cy) throw new ActionError('Batch tidak ditemukan atau sudah ditutup.');

    /* Jendelanya ditutup oleh catatan apa pun yang angkanya sudah terlanjur
       dihitung dari jumlah lama. Diperiksa satu per satu supaya pesannya
       menyebut apa yang menghalangi. Kematian ikut menutup — begitu ada satu
       ekor mati tercatat, persen mortalitas sudah dilaporkan dari jumlah lama. */
    const ada = async (sql, args) => +(await c.query(sql, args)).rows[0].n > 0;
    if (await ada(`SELECT COUNT(*) n FROM feed_transaction WHERE cycle_id=$1 AND deleted_at IS NULL`, [cy.id]))
      throw new ActionError(`Batch ${cy.code} sudah punya catatan pakan, jadi jumlah DOD-nya terkunci. Jatah per ekor dan FCR sudah dihitung dari jumlah yang lama.`);
    if (await ada(`SELECT COUNT(*) n FROM weight_record WHERE cycle_id=$1 AND deleted_at IS NULL`, [cy.id]))
      throw new ActionError(`Batch ${cy.code} sudah pernah ditimbang, jadi jumlah DOD-nya terkunci.`);
    if (await ada(`SELECT COUNT(*) n FROM population_tx WHERE cycle_id=$1 AND type <> 'DOD_IN'`, [cy.id]))
      throw new ActionError(`Batch ${cy.code} sudah ada perubahan populasi — kematian, pindah kandang, atau panen. Jumlah DOD-nya terkunci.`);

    /* Baris DOD yang ada sekarang. Satu baris per kandang. */
    const baris = (await c.query(
      `SELECT pt.id, pt.qty, pt.barn_id, b.code, b.name, b.capacity
         FROM population_tx pt JOIN barn b ON b.id=pt.barn_id
        WHERE pt.cycle_id=$1 AND pt.type='DOD_IN' ORDER BY b.code`, [cy.id])).rows;
    if (!baris.length) throw new ActionError('Batch ini tidak punya catatan DOD masuk. Hubungi OWNER.');

    /* Menyusun jumlah baru per kandang. Bentuk sederhana hanya boleh dipakai
       kalau batch-nya memang satu kandang — kalau tidak, aplikasi tidak tahu
       kandang mana yang dimaksud dan lebih baik menolak daripada menebak. */
    let target;
    if (v.barns && v.barns.length) {
      target = new Map(v.barns.map(x => [x.code.toUpperCase(), x.qty]));
      for (const k of target.keys())
        if (!baris.some(r => r.code === k)) throw new ActionError(`Kandang ${k} bukan bagian dari batch ${cy.code}.`);
      if (target.size !== baris.length)
        throw new ActionError(`Batch ${cy.code} terisi di ${baris.length} kandang. Isi jumlah barunya untuk semuanya.`);
    } else if (v.qty != null) {
      if (baris.length > 1)
        throw new ActionError(`Batch ${cy.code} terisi di ${baris.length} kandang (${baris.map(r => r.code).join(', ')}). Isi jumlah barunya per kandang.`);
      target = new Map([[baris[0].code, v.qty]]);
    } else {
      throw new ActionError('Isi jumlah DOD yang benar.');
    }

    for (const r of baris) {
      const baru = target.get(r.code);
      if (baru > r.capacity) throw new ActionError(`${r.name} hanya muat ${r.capacity} ekor, diisi ${baru}.`);
    }
    const totalBaru = [...target.values()].reduce((a, x) => a + x, 0);
    const totalLama = baris.reduce((a, r) => a + r.qty, 0);
    if (totalBaru === totalLama && baris.every(r => target.get(r.code) === r.qty))
      throw new ActionError('Jumlah DOD-nya sama dengan yang sudah tercatat.');

    /* Penanda ini yang dibaca trigger pengunci di database. Lokal transaksi,
       jadi mati sendiri begitu action ini selesai. */
    await c.query(`SELECT set_config('pf.ubah_dod_qty', $1, true)`, [cy.id]);
    await c.query(`UPDATE cycle SET dod_qty=$1, updated_by=$2, updated_at=now() WHERE id=$3`, [totalBaru, user.id, cy.id]);
    for (const r of baris) {
      const baru = target.get(r.code);
      if (baru !== r.qty) await c.query(`UPDATE population_tx SET qty=$1 WHERE id=$2`, [baru, r.id]);
    }
    await c.query(`SELECT set_config('pf.ubah_dod_qty', '', true)`);

    const rincian = baris.map(r => `${r.code} ${r.qty}→${target.get(r.code)}`).join(', ');
    await audit(c, user.id, 'UPDATE', 'cycle',
      `Jumlah DOD batch ${cy.code} diperbaiki — ${totalLama} → ${totalBaru} ekor (${rincian}). Alasan: ${v.alasan}`, cy.id,
      { qty: totalLama }, { qty: totalBaru, rincian, alasan: v.alasan });
    return { code: cy.code, dari: totalLama, ke: totalBaru };
  },

  /* Mengubah satu baris apa pun di tabel yang terdaftar. Tanpa jejak —
   * lihat catatan panjang di atas berkas ini. */
  async EDIT_BEBAS(c, p, user) {
    need(user, ['OWNER']);
    if (!(await bebasNyala(c))) throw new ActionError('Mode Edit Bebas sedang mati. Nyalakan dulu di Pengaturan.');
    const v = z.object({
      tabel: z.string().min(1),
      id: z.string().uuid('ID barisnya tidak sah.'),
      isi: z.record(z.any())
    }).parse(p);

    const kolomBoleh = TABEL_BEBAS[v.tabel];
    if (!kolomBoleh) throw new ActionError(`Tabel ${v.tabel} tidak ada di daftar yang bisa diubah.`);
    const kolom = Object.keys(v.isi);
    if (!kolom.length) throw new ActionError('Tidak ada kolom yang diisi.');
    const asing = kolom.filter(k => !kolomBoleh.includes(k));
    if (asing.length) throw new ActionError(`Kolom ${asing.join(', ')} tidak bisa diubah di tabel ${v.tabel}.`);

    const set = kolom.map((k, i) => `"${k}"=$${i + 1}`).join(', ');
    const args = kolom.map(k => v.isi[k] === '' ? null : v.isi[k]);
    await c.query(`SELECT set_config('pf.bebas', 'on', true)`);
    const r = await c.query(`UPDATE "${v.tabel}" SET ${set} WHERE id=$${kolom.length + 1} RETURNING id`, [...args, v.id]);
    await c.query(`SELECT set_config('pf.bebas', '', true)`);
    if (!r.rows.length) throw new ActionError('Barisnya tidak ditemukan.');
    return { tabel: v.tabel, id: v.id, kolom: kolom.length };
  },

  /* Membaca baris mentah satu tabel, apa adanya seperti di database.
   * Sengaja mentah: layar Edit Bebas menampilkan dan mengirim balik nama
   * kolom yang persis sama, jadi tidak ada lapisan penerjemah yang bisa
   * ketinggalan kalau skemanya berubah. */
  async BARIS_BEBAS(c, p, user) {
    need(user, ['OWNER']);
    if (!(await bebasNyala(c))) throw new ActionError('Mode Edit Bebas sedang mati. Nyalakan dulu di Pengaturan.');
    const v = z.object({ tabel: z.string().min(1), cari: z.string().trim().max(80).optional(), limit: z.number().int().positive().max(300).optional() }).parse(p);
    const kolomBoleh = TABEL_BEBAS[v.tabel];
    if (!kolomBoleh) throw new ActionError(`Tabel ${v.tabel} tidak ada di daftar yang bisa diubah.`);

    const semua = (await c.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`,
      [v.tabel])).rows;
    if (!semua.length) throw new ActionError(`Tabel ${v.tabel} tidak ada di database.`);
    const punya = n => semua.some(x => x.column_name === n);
    const urut = punya('occurred_at') ? 'occurred_at' : punya('created_at') ? 'created_at' : 'id';

    const r = await c.query(`SELECT * FROM "${v.tabel}" ORDER BY "${urut}" DESC LIMIT $1`, [v.limit || 100]);
    /* Kolom yang boleh diubah dikirim terpisah supaya layar tahu mana yang
       jadi kotak isian dan mana yang cuma ditampilkan. */
    return { tabel: v.tabel, kolom: semua.map(x => ({ nama: x.column_name, tipe: x.data_type })), boleh: kolomBoleh, baris: r.rows };
  },

  /* Menghapus satu baris, permanen. Tidak ada tempat sampah. */
  async HAPUS_BEBAS(c, p, user) {
    need(user, ['OWNER']);
    if (!(await bebasNyala(c))) throw new ActionError('Mode Edit Bebas sedang mati. Nyalakan dulu di Pengaturan.');
    const v = z.object({ tabel: z.string().min(1), id: z.string().uuid('ID barisnya tidak sah.') }).parse(p);
    if (!TABEL_BEBAS[v.tabel]) throw new ActionError(`Tabel ${v.tabel} tidak ada di daftar yang bisa diubah.`);
    await c.query(`SELECT set_config('pf.bebas', 'on', true)`);
    const r = await c.query(`DELETE FROM "${v.tabel}" WHERE id=$1 RETURNING id`, [v.id]);
    await c.query(`SELECT set_config('pf.bebas', '', true)`);
    if (!r.rows.length) throw new ActionError('Barisnya tidak ditemukan.');
    return { tabel: v.tabel, id: v.id };
  },

  async CYCLE_CLOSE(c, p, user) {
    need(user, ['OWNER']);
    const v = z.object({ code: z.string().trim().optional(), barn: z.string().trim().optional(), note: z.string().trim().optional(), carryRemaining: z.boolean().optional() }).parse(p);
    // Dengan banyak batch jalan bersamaan, harus jelas batch MANA yang ditutup
    let cy;
    if (v.code) {
      cy = (await c.query(`SELECT * FROM cycle WHERE code=$1 AND status='ACTIVE'`, [v.code])).rows[0];
      if (!cy) throw new ActionError(`Batch ${v.code} tidak ditemukan atau sudah ditutup.`);
    } else if (v.barn) {
      const bb = await barnId(c, v.barn, user); cy = await cycleOfBarn(c, bb, v.barn);
    } else {
      const all = (await c.query(`SELECT code FROM cycle WHERE status='ACTIVE' ORDER BY dod_date`)).rows;
      if (all.length > 1) throw new ActionError(`Ada ${all.length} batch berjalan (${all.map(x => x.code).join(', ')}). Sebutkan batch mana yang ditutup.`);
      cy = await activeCycle(c);
    }

    const left = (await c.query(`SELECT barn_id, population FROM v_population WHERE cycle_id=$1 AND population > 0`, [cy.id])).rows;
    const total = left.reduce((a, r) => a + Number(r.population), 0);
    if (total > 0 && !v.carryRemaining) {
      throw new ActionError(`Masih ada ${total} ekor tercatat di kandang. Panen atau jual dulu, atau tandai sisanya dibawa keluar dari siklus ini.`);
    }
    for (const r of left) {
      await c.query(`INSERT INTO population_tx(cycle_id,barn_id,type,qty,ref_type,ref_id,occurred_at,created_by)
        VALUES ($1,$2,'TRANSFER_OUT',$3,'cycle',$1,now(),$4)`, [cy.id, r.barn_id, -Number(r.population), user.id]);
    }

    const s = (await c.query('SELECT * FROM v_cycle_summary WHERE cycle_id=$1', [cy.id])).rows[0];
    await c.query(`UPDATE cycle SET status='CLOSED', stage='HARVEST', closed_at=now(), closed_by=$1, close_note=$2, updated_by=$1, updated_at=now() WHERE id=$3`,
      [user.id, v.note || null, cy.id]);

    /* POTRET HPP — dibuat di transaksi yang sama dengan penutupan, jadi tidak
       mungkin ada siklus CLOSED tanpa potret, atau potret setengah jadi.
       Dibaca sekali di sini selagi belum ada potretnya (v_cycle_summary masih
       menghitung berjalan), lalu dibekukan. Setelah baris ini, angka batch
       tidak berubah lagi oleh nota apa pun — termasuk nota bertanggal mundur. */
    const live = (await c.query('SELECT * FROM v_cycle_summary WHERE cycle_id=$1', [cy.id])).rows[0];
    await c.query(`INSERT INTO cycle_hpp_snapshot
      (cycle_id,dod_cost,operating_cost,total_cost,revenue,profit,harvest_kg,harvest_qty,
       hpp_per_kg,hpp_per_ekor,feed_kg,closed_at,formula_version,created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,
        CASE WHEN $7::numeric > 0 THEN round($4::numeric/$7::numeric,2) END,
        CASE WHEN $8::integer > 0 THEN round($4::numeric/$8::integer,2) END,
        $9,now(),$10,$11)`,
      [cy.id, live.dod_cost, live.operating_cost, live.cost_total, live.revenue, live.profit,
       live.harvest_weight_kg, live.harvest_qty, live.feed_kg, FORMULA_HPP, user.id]);

    const out = (await c.query('SELECT * FROM v_cycle_summary WHERE cycle_id=$1', [cy.id])).rows[0];
    await audit(c, user.id, 'UPDATE', 'cycle',
      `Siklus ${cy.code} ditutup — ${out.days} hari, panen ${out.harvested} ekor / ${out.harvest_weight_kg} kg, mati ${out.deaths} ekor (${out.mortality_pct || 0}%), FCR ${out.fcr_final || '-'}, pendapatan ${rp(out.revenue)}, modal ${rp(out.cost_total)}, laba ${rp(out.profit)}` +
      (total > 0 ? ` — ${total} ekor sisa dibawa keluar` : ''),
      cy.id, { status: 'ACTIVE' }, { status: 'CLOSED' });
    // Angka keuangan hanya ke peran keuangan. Manager tetap diberi tahu siklusnya
    // ditutup beserta angka operasional yang memang bagian pekerjaannya.
    await notify(c, ['OWNER', 'ADMIN'], 'cycle_closed', `Siklus ${cy.code} ditutup`,
      `Laba ${rp(out.profit)} — FCR ${out.fcr_final || '-'}, mortalitas ${out.mortality_pct || 0}%`, '/laporan');
    await notify(c, ['MANAGER'], 'cycle_closed', `Siklus ${cy.code} ditutup`,
      `${out.days} hari — panen ${out.harvested} ekor, FCR ${out.fcr_final || '-'}, mortalitas ${out.mortality_pct || 0}%`, '/laporan');
    return { code: cy.code, summary: out, carried: total };
  },

  /* ---------------- MASTER PRODUK & STOK ---------------- */
  async PRODUCT_SAVE(c, p, user) {
    need(user, ['OWNER', 'ADMIN']);
    const v = z.object({
      id: uuid.optional(),
      name: z.string().trim().min(2),
      type: z.enum(['LIVE', 'CUT', 'CARCASS']),
      description: z.string().trim().optional(),
      pricePerKg: z.number().nonnegative(),
      minOrder: z.number().int().positive(),
      avgWeightKg: z.number().positive(),
      stockSource: z.enum(['POPULATION', 'INVENTORY']),
      inventoryId: uuid.optional(),
      published: z.boolean().optional()
    }).parse(p);
    if (v.stockSource === 'INVENTORY' && !v.inventoryId) throw new ActionError('Produk dari gudang harus memilih item stok.');
    const farm = (await c.query('SELECT id FROM farm LIMIT 1')).rows[0];
    if (v.id) {
      await c.query(`UPDATE product SET name=$1,type=$2,description=NULLIF($3,''),price_per_kg=$4,min_order=$5,avg_weight_kg=$6,stock_source=$7,inventory_id=$8,is_published=COALESCE($9,is_published),updated_at=now() WHERE id=$10`,
        [v.name, v.type, v.description || '', v.pricePerKg, v.minOrder, v.avgWeightKg, v.stockSource, v.stockSource === 'INVENTORY' ? v.inventoryId : null, v.published ?? null, v.id]);
      await audit(c, user.id, 'UPDATE', 'product', `Produk ${v.name} diperbarui \u2014 ${v.pricePerKg}/kg`, v.id);
      return { id: v.id };
    }
    const r = await c.query(`INSERT INTO product(farm_id,name,type,description,price_per_kg,min_order,avg_weight_kg,stock_source,inventory_id,is_published)
      VALUES ($1,$2,$3,NULLIF($4,''),$5,$6,$7,$8,$9,COALESCE($10,true)) RETURNING id`,
      [farm.id, v.name, v.type, v.description || '', v.pricePerKg, v.minOrder, v.avgWeightKg, v.stockSource, v.stockSource === 'INVENTORY' ? v.inventoryId : null, v.published ?? null]);
    await audit(c, user.id, 'CREATE', 'product', `Produk ${v.name} dibuat \u2014 ${v.pricePerKg}/kg`, r.rows[0].id);
    return { id: r.rows[0].id };
  },
  async INVENTORY_SAVE(c, p, user) {
    need(user, ['OWNER', 'ADMIN']);
    const v = z.object({
      id: uuid.optional(),
      name: z.string().trim().min(2),
      category: z.string().trim().min(2),
      unit: z.string().trim().min(1),
      minQty: z.number().nonnegative().optional(),
      avgWeightKg: z.number().positive().optional()
    }).parse(p);
    const farm = (await c.query('SELECT id FROM farm LIMIT 1')).rows[0];
    if (v.id) {
      await c.query('UPDATE inventory SET name=$1,category=$2,unit=$3,min_qty=COALESCE($4,min_qty),avg_weight_kg=$5 WHERE id=$6',
        [v.name, v.category, v.unit, v.minQty ?? null, v.avgWeightKg ?? null, v.id]);
      await audit(c, user.id, 'UPDATE', 'inventory', `Item stok ${v.name} diperbarui`, v.id);
      return { id: v.id };
    }
    const r = await c.query('INSERT INTO inventory(farm_id,name,category,unit,min_qty,avg_weight_kg) VALUES ($1,$2,$3,$4,COALESCE($5,0),$6) RETURNING id',
      [farm.id, v.name, v.category, v.unit, v.minQty ?? null, v.avgWeightKg ?? null]);
    await audit(c, user.id, 'CREATE', 'inventory', `Item stok ${v.name} (${v.category}) dibuat`, r.rows[0].id);
    return { id: r.rows[0].id };
  },
  /* Nonaktifkan / aktifkan kembali item stok — permintaan Abdur 10 Des 2026.
     Item yang sudah punya riwayat TIDAK boleh dihapus betulan: catatan barang
     masuk lamanya akan menggantung tanpa nama dan stok opname jadi tidak bisa
     ditelusuri. Nonaktif menyembunyikannya dari daftar, riwayatnya tetap utuh. */
  async INVENTORY_TOGGLE(c, p, user) {
    need(user, ['OWNER', 'ADMIN']);
    const v = z.object({ id: uuid }).parse(p);
    const it = (await c.query('SELECT id,name,is_active FROM inventory WHERE id=$1', [v.id])).rows[0];
    if (!it) throw new ActionError('Item stok tidak ditemukan.');
    /* Item yang masih ada isinya jangan dinonaktifkan: stoknya hilang dari layar
       padahal barangnya masih ada di gudang, dan opname berikutnya jadi selisih
       yang tidak bisa dijelaskan. */
    const qty = Number((await c.query('SELECT COALESCE(qty,0) qty FROM v_inventory_stock WHERE inventory_id=$1', [v.id])).rows[0]?.qty || 0);
    if (it.is_active && qty > 0)
      throw new ActionError(`${it.name} masih ada ${qty} di gudang. Keluarkan dulu stoknya sebelum dinonaktifkan.`);
    await c.query('UPDATE inventory SET is_active=NOT is_active WHERE id=$1', [v.id]);
    await audit(c, user.id, 'UPDATE', 'inventory',
      `Item stok ${it.name} ${it.is_active ? 'dinonaktifkan' : 'diaktifkan kembali'}`, v.id);
    return { aktif: !it.is_active };
  },
  /* Hapus betulan — HANYA untuk item yang belum pernah dipakai sama sekali.
     Gunanya satu: membatalkan salah ketik yang baru dibuat. Begitu item punya
     transaksi atau dipakai produk penjualan, satu-satunya jalan adalah nonaktif. */
  async INVENTORY_DELETE(c, p, user) {
    need(user, ['OWNER']);
    const v = z.object({ id: uuid }).parse(p);
    const it = (await c.query('SELECT id,name FROM inventory WHERE id=$1', [v.id])).rows[0];
    if (!it) throw new ActionError('Item stok tidak ditemukan.');
    const tx = Number((await c.query('SELECT count(*)::int n FROM inventory_tx WHERE inventory_id=$1', [v.id])).rows[0].n);
    if (tx > 0)
      throw new ActionError(`${it.name} sudah punya ${tx} catatan pergerakan stok, jadi tidak bisa dihapus. Nonaktifkan saja — riwayatnya tetap tersimpan.`);
    const pr = Number((await c.query('SELECT count(*)::int n FROM product WHERE inventory_id=$1', [v.id])).rows[0].n);
    if (pr > 0)
      throw new ActionError(`${it.name} dipakai oleh ${pr} produk penjualan. Ubah produknya dulu, atau nonaktifkan item ini.`);
    await c.query('DELETE FROM inventory WHERE id=$1', [v.id]);
    await audit(c, user.id, 'DELETE', 'inventory', `Item stok ${it.name} dihapus (belum pernah ada transaksi)`, v.id);
    return { ok: true };
  },

  /* ---------------- KANDANG ---------------- */
  async BARN_CREATE(c, p, user) {
    need(user, ['OWNER']);
    /* targetMati: target mortalitas khusus kandang ini (migrasi 025). Boleh
       dikosongkan — kandang tanpa target ikut target farm. */
    const v = z.object({ code: z.string().trim().min(1).max(4), name: z.string().trim().min(2), capacity: z.number().int().positive('Kapasitas harus lebih dari 0.'),
      targetMati: z.number().positive().max(100).nullish(), note: z.string().trim().optional() }).parse(p);
    const code = v.code.toUpperCase();
    if (!/^[A-Z0-9]+$/.test(code)) throw new ActionError('Kode kandang hanya huruf/angka, contoh: D atau K4.');
    const farm = (await c.query('SELECT id FROM farm LIMIT 1')).rows[0];
    const dup = (await c.query('SELECT id FROM barn WHERE farm_id=$1 AND code=$2', [farm.id, code])).rows[0];
    if (dup) throw new ActionError(`Kode kandang "${code}" sudah dipakai.`);
    const r = await c.query(`INSERT INTO barn(farm_id,code,name,capacity,target_mort_pct,note) VALUES ($1,$2,$3,$4,$5,NULLIF($6,'')) RETURNING id`, [farm.id, code, v.name, v.capacity, v.targetMati ?? null, v.note || '']);
    await audit(c, user.id, 'CREATE', 'barn', `Kandang ${v.name} (${code}) dibuat \u2014 kapasitas ${v.capacity} ekor${v.targetMati ? `, target mati ${v.targetMati}%` : ''}`, r.rows[0].id, null, { code, name: v.name, capacity: v.capacity, targetMati: v.targetMati ?? null });
    return { id: r.rows[0].id };
  },
  async BARN_UPDATE(c, p, user) {
    need(user, ['OWNER']);
    const v = z.object({ code: z.string().trim().min(1), name: z.string().trim().min(2), capacity: z.number().int().positive('Kapasitas harus lebih dari 0.'),
      targetMati: z.number().positive().max(100).nullish(), note: z.string().trim().optional() }).parse(p);
    const b = (await c.query('SELECT id,code,name,capacity,target_mort_pct,note FROM barn WHERE code=$1', [v.code.toUpperCase()])).rows[0];
    if (!b) throw new ActionError('Kandang tidak ditemukan.');
    const pop = +(await c.query('SELECT COALESCE(SUM(population),0) n FROM v_population WHERE barn_id=$1', [b.id])).rows[0].n;
    if (v.capacity < pop) throw new ActionError(`Kapasitas tidak boleh di bawah populasi saat ini (${pop} ekor).`);
    const tgtBaru = v.targetMati ?? null;
    await c.query(`UPDATE barn SET name=$1, capacity=$2, target_mort_pct=$3, note=NULLIF($4,''), updated_at=now() WHERE id=$5`, [v.name, v.capacity, tgtBaru, v.note || '', b.id]);
    const diff = [];
    if (b.name !== v.name) diff.push(`nama ${b.name} \u2192 ${v.name}`);
    if (b.capacity !== v.capacity) diff.push(`kapasitas ${b.capacity} \u2192 ${v.capacity}`);
    const tgtLama = b.target_mort_pct == null ? null : +b.target_mort_pct;
    if (tgtLama !== tgtBaru) diff.push(`target mati ${tgtLama == null ? 'ikut farm' : tgtLama + '%'} \u2192 ${tgtBaru == null ? 'ikut farm' : tgtBaru + '%'}`);
    if ((b.note || '') !== (v.note || '')) diff.push('catatan diubah');
    await audit(c, user.id, 'UPDATE', 'barn', `Kandang ${v.name}${diff.length ? ' \u2014 ' + diff.join('; ') : ''}`, b.id, { name: b.name, capacity: b.capacity, note: b.note }, { name: v.name, capacity: v.capacity, note: v.note || null });
    return {};
  },
  async BARN_TOGGLE(c, p, user) {
    need(user, ['OWNER']);
    const v = z.object({ code: z.string().trim().min(1) }).parse(p);
    const b = (await c.query('SELECT id,name,is_active FROM barn WHERE code=$1', [v.code.toUpperCase()])).rows[0];
    if (!b) throw new ActionError('Kandang tidak ditemukan.');
    if (b.is_active) {
      const pop = +(await c.query('SELECT COALESCE(SUM(population),0) n FROM v_population WHERE barn_id=$1', [b.id])).rows[0].n;
      if (pop > 0) throw new ActionError(`Kandang masih berisi ${pop} ekor. Kosongkan dulu sebelum dinonaktifkan.`);
      const staff = +(await c.query('SELECT count(*) n FROM app_user WHERE barn_id=$1 AND is_active', [b.id])).rows[0].n;
      if (staff > 0) throw new ActionError(`Masih ada ${staff} anak kandang yang ditugaskan di sini. Pindahkan dulu.`);
    }
    await c.query('UPDATE barn SET is_active = NOT is_active, updated_at=now() WHERE id=$1', [b.id]);
    await audit(c, user.id, 'UPDATE', 'barn', `Kandang ${b.name} ${b.is_active ? 'dinonaktifkan' : 'diaktifkan'}`, b.id);
    return { active: !b.is_active };
  },

  /* ---------------- PENGGUNA & KONFIGURASI ---------------- */
  async USER_CREATE(c, p, user) {
    need(user, ['OWNER', 'ADMIN']);
    const v = z.object({ name: z.string().min(2), role: z.enum(['OWNER', 'MANAGER', 'ADMIN', 'ANAK_KANDANG']), barn: z.string().optional(), phone: z.string().min(6), email: z.string().email().optional().or(z.literal('')), password: z.string().min(8, 'Password minimal 8 karakter.') }).parse(p);
    if (v.role === 'OWNER' && user.role !== 'OWNER') deny('Hanya OWNER yang dapat membuat akun OWNER.');
    const farm = (await c.query('SELECT id FROM farm LIMIT 1')).rows[0];
    const b = v.barn ? (await c.query('SELECT id FROM barn WHERE code=$1', [v.barn])).rows[0]?.id : null;
    const hash = await argon2.hash(v.password, { type: argon2.argon2id });
    const r = await c.query(`INSERT INTO app_user(farm_id,name,phone,email,role,barn_id,password_hash,password_changed_at) VALUES ($1,$2,$3,NULLIF($4,''),$5,$6,$7,now()) RETURNING id`, [farm.id, v.name, v.phone, v.email || '', v.role, b, hash]);
    await audit(c, user.id, 'CREATE', 'app_user', `Pengguna ${v.name} (${v.role}) dibuat`, r.rows[0].id);
    return { id: r.rows[0].id };
  },
  async USER_UPDATE(c, p, user) {
    need(user, ['OWNER', 'ADMIN']);
    const v = z.object({ id: uuid, name: z.string().min(2), phone: z.string().min(6), email: z.string().email('Format email tidak valid.').optional().or(z.literal('')), role: z.enum(['OWNER', 'MANAGER', 'ADMIN', 'ANAK_KANDANG']), barn: z.string().optional() }).parse(p);
    const t = (await c.query('SELECT id,name,phone,email,role,barn_id FROM app_user WHERE id=$1', [v.id])).rows[0];
    if (!t) throw new ActionError('Pengguna tidak ditemukan.');
    if ((t.role === 'OWNER' || v.role === 'OWNER') && user.role !== 'OWNER') deny('Hanya OWNER yang dapat mengubah akun OWNER.');
    if (t.role === 'OWNER' && v.role !== 'OWNER') {
      const n = +(await c.query(`SELECT count(*) n FROM app_user WHERE role='OWNER' AND is_active AND id<>$1`, [v.id])).rows[0].n;
      if (!n) deny('Harus tersisa minimal satu OWNER aktif.');
    }
    const b = v.role === 'ANAK_KANDANG' ? (await c.query('SELECT id FROM barn WHERE code=$1', [v.barn || ''])).rows[0]?.id : null;
    if (v.role === 'ANAK_KANDANG' && !b) throw new ActionError('Anak kandang wajib punya kandang.');
    await c.query(`UPDATE app_user SET name=$1, phone=$2, email=NULLIF($3,''), role=$4, barn_id=$5, updated_at=now() WHERE id=$6`, [v.name, v.phone, v.email || '', v.role, b, v.id]);
    const diff = [];
    if (t.name !== v.name) diff.push(`nama ${t.name} \u2192 ${v.name}`);
    if (t.phone !== v.phone) diff.push(`HP ${t.phone} \u2192 ${v.phone}`);
    if ((t.email || '') !== (v.email || '')) diff.push(`email ${t.email || '-'} \u2192 ${v.email || '-'}`);
    if (t.role !== v.role) diff.push(`role ${t.role} \u2192 ${v.role}`);
    await audit(c, user.id, 'UPDATE', 'app_user', `Data ${v.name} diubah${diff.length ? ' \u2014 ' + diff.join('; ') : ''}`, v.id, { name: t.name, phone: t.phone, email: t.email, role: t.role }, { name: v.name, phone: v.phone, email: v.email || null, role: v.role });
    return {};
  },
  async USER_DELETE(c, p, user) {
    need(user, ['OWNER']);
    const v = z.object({ id: uuid }).parse(p);
    if (v.id === user.id) throw new ActionError('Tidak bisa menghapus akun sendiri.');
    const t = (await c.query('SELECT id,name,role,archived_at FROM app_user WHERE id=$1', [v.id])).rows[0];
    if (!t) throw new ActionError('Pengguna tidak ditemukan.');
    if (t.archived_at) throw new ActionError(`${t.name} sudah diarsipkan.`);
    if (t.role === 'OWNER') {
      const n = +(await c.query(`SELECT count(*) n FROM app_user WHERE role='OWNER' AND is_active AND archived_at IS NULL AND id<>$1`, [v.id])).rows[0].n;
      if (!n) deny('Harus tersisa minimal satu OWNER aktif.');
    }
    await c.query('DELETE FROM session WHERE user_id=$1', [v.id]);

    // Coba hapus betulan. Kalau baris ini masih dirujuk riwayat mana pun
    // (transaksi, lampiran, approval, atau audit log), PostgreSQL menolak —
    // dan itu memang yang kita mau: riwayat tidak boleh jadi yatim.
    let removed = false;
    await c.query('SAVEPOINT try_delete');
    try {
      await c.query('DELETE FROM app_user WHERE id=$1', [v.id]);
      await c.query('RELEASE SAVEPOINT try_delete');
      removed = true;
    } catch (e) {
      await c.query('ROLLBACK TO SAVEPOINT try_delete');
      if (e.code !== '23503') throw e;
      await c.query('UPDATE app_user SET archived_at=now(), is_active=false, password_hash=NULL, updated_at=now() WHERE id=$1', [v.id]);
    }
    await audit(c, user.id, removed ? 'DELETE' : 'UPDATE', 'app_user',
      removed ? `Pengguna ${t.name} (${t.role}) dihapus permanen \u2014 belum punya riwayat apa pun`
              : `Pengguna ${t.name} (${t.role}) diarsipkan \u2014 masih terpakai di riwayat, baris tidak dihapus`,
      v.id, { name: t.name, role: t.role }, null);
    return { removed, name: t.name };
  },
  async USER_PASSWORD(c, p, user, _file, req) {
    const v = z.object({ id: uuid, current: z.string().optional(), password: z.string().min(8, 'Password minimal 8 karakter.') }).parse(p);
    const t = (await c.query('SELECT id,name,role,password_hash FROM app_user WHERE id=$1', [v.id])).rows[0];
    if (!t) throw new ActionError('Pengguna tidak ditemukan.');
    const self = v.id === user.id;
    if (self) {
      if (!v.current || !t.password_hash || !(await argon2.verify(t.password_hash, v.current))) throw new ActionError('Password lama salah.');
    } else {
      need(user, ['OWNER', 'ADMIN']);
      if (t.role === 'OWNER' && user.role !== 'OWNER') deny('Hanya OWNER yang dapat mengatur password OWNER.');
    }
    const hash = await argon2.hash(v.password, { type: argon2.argon2id });
    await c.query('UPDATE app_user SET password_hash=$1, password_changed_at=now(), failed_logins=0, locked_until=NULL, updated_at=now() WHERE id=$2', [hash, v.id]);
    // paksa login ulang di semua perangkat lain, sesi yang sedang dipakai tetap hidup
    await c.query('DELETE FROM session WHERE user_id=$1 AND id <> $2', [v.id, req?.cookies?.pf_session || '00000000-0000-0000-0000-000000000000']);
    await audit(c, user.id, 'UPDATE', 'app_user', self ? 'Mengganti password sendiri' : `Password ${t.name} diatur ulang oleh ${user.role}`, v.id);
    return { self };
  },
  async USER_TOGGLE(c, p, user) {
    need(user, ['OWNER', 'ADMIN']);
    const v = z.object({ id: uuid }).parse(p);
    if (v.id === user.id) throw new ActionError('Tidak bisa menonaktifkan akun sendiri.');
    const r = await c.query(`UPDATE app_user SET is_active = NOT is_active WHERE id=$1 RETURNING name,is_active`, [v.id]);
    await c.query('DELETE FROM session WHERE user_id=$1', [v.id]);
    await audit(c, user.id, 'UPDATE', 'app_user', `${r.rows[0].name} ${r.rows[0].is_active ? 'diaktifkan' : 'dinonaktifkan'}`, v.id);
    return { active: r.rows[0].is_active };
  },
  async CONFIG_SAVE(c, p, user) {
    need(user, ['OWNER']);
    // Hanya aturan tingkat farm. Target bobot, hari panen, dan bobot DOD
    // diisi per batch di form Batch Baru, bukan di sini.
    const map = {
      targetMortalitasPct: 'target_mortalitas_pct', minStokPakanHari: 'min_stok_pakan_hari',
      batasMortalitasHarian: 'batas_mortalitas_harian', batasPakanPct: 'batas_deviasi_pakan_pct',
      batasSelisihKg: 'batas_selisih_opname_kg', ambangApprovalRp: 'ambang_approval_rp', jadwalTimbangHari: 'jadwal_timbang_hari'
    };
    const changes = [];
    for (const [k, key] of Object.entries(map)) if (p[k] !== undefined) {
      const val = z.number().nonnegative().parse(+p[k]);
      const row = (await c.query('SELECT value, updated_by FROM master_config WHERE key=$1', [key])).rows[0];
      const old = row?.value;
      // Angka bawaan harus tetap ditulis walau nilainya sama, supaya tercatat
      // sebagai milik pemilik farm dan label BAWAAN hilang.
      if (Number(old) !== val || !row?.updated_by) {
        await c.query(`UPDATE master_config SET value=$1::jsonb, updated_by=$2, updated_at=now() WHERE key=$3`, [JSON.stringify(val), user.id, key]);
        changes.push(`${key}: ${old} → ${val}`);
      }
    }

    /* Foto wajib per kegiatan (migrasi 033). Dipisah dari daftar angka di
       atas karena nilainya boolean, dan false adalah nilai yang sah — bukan
       "belum diisi". */
    /* modeEditBebas ikut di sini karena bentuknya sama (boolean, dan false
       adalah nilai sah), tapi hanya OWNER yang boleh menyentuhnya. */
    if (p.modeEditBebas !== undefined) need(user, ['OWNER']);
    const saklarFoto = { fotoWajibPakan: 'foto_wajib_pakan', fotoWajibKematian: 'foto_wajib_kematian', fotoWajibTimbang: 'foto_wajib_timbang', modeEditBebas: 'mode_edit_bebas' };
    for (const [k, key] of Object.entries(saklarFoto)) if (p[k] !== undefined) {
      const val = z.boolean().parse(p[k] === true || p[k] === 'true' || p[k] === 1 || p[k] === '1');
      const row = (await c.query('SELECT value, updated_by FROM master_config WHERE key=$1', [key])).rows[0];
      const old = row?.value;
      if (old !== val || !row?.updated_by) {
        await c.query(`UPDATE master_config SET value=$1::jsonb, updated_by=$2, updated_at=now() WHERE key=$3`, [JSON.stringify(val), user.id, key]);
        changes.push(`${key}: ${old} → ${val}`);
      }
    }

    /* Pakem jatah pakan farm */
    if (p.pakemPakan !== undefined) {
      const g = skemaJatah.parse(Array.isArray(p.pakemPakan) ? p.pakemPakan.map(Number) : []);
      await c.query(`UPDATE master_config SET value=$1::jsonb, updated_by=$2, updated_at=now() WHERE key='pakem_pakan'`, [JSON.stringify(jadiPlan(g)), user.id]);
      changes.push(`pakem_pakan: ${g.join(' / ')} g/ekor/hari`);
    }

    /* Jam kerja kandang */
    if (p.jamMulai !== undefined || p.jamSelesai !== undefined) {
      const row = (await c.query(`SELECT value, updated_by FROM master_config WHERE key='jam_kerja'`)).rows[0];
      const old = row.value;
      const jam = z.number().int().min(0).max(23);
      const nv = { mulai: jam.parse(+(p.jamMulai ?? old.mulai)), selesai: jam.parse(+(p.jamSelesai ?? old.selesai)) };
      if (nv.selesai <= nv.mulai) throw new ActionError('Jam selesai harus lebih besar dari jam mulai.');
      if (nv.mulai !== +old.mulai || nv.selesai !== +old.selesai || !row.updated_by) {
        await c.query(`UPDATE master_config SET value=$1::jsonb, updated_by=$2, updated_at=now() WHERE key='jam_kerja'`, [JSON.stringify(nv), user.id]);
        changes.push(`jam_kerja: ${old.mulai}-${old.selesai} → ${nv.mulai}-${nv.selesai}`);
      }
    }
    // Kontak website: teks, bukan angka
    const teks = { kontakWhatsapp: 'kontak_whatsapp', kontakEmail: 'kontak_email', kontakAlamat: 'kontak_alamat', kontakJam: 'kontak_jam' };
    for (const [k, key] of Object.entries(teks)) if (p[k] !== undefined) {
      const val = z.string().trim().max(120).parse(String(p[k]));
      const old = (await c.query('SELECT value FROM master_config WHERE key=$1', [key])).rows[0]?.value;
      if (String(old ?? '') !== val) {
        await c.query(`UPDATE master_config SET value=$1::jsonb, updated_by=$2, updated_at=now() WHERE key=$3`, [JSON.stringify(val), user.id, key]);
        changes.push(`${key}: "${old ?? ''}" → "${val}"`);
      }
    }
    if (changes.length) await audit(c, user.id, 'CONFIG', 'master_config', `Master data diubah — ${changes.join('; ')}`, 'MASTER');
    return { changed: changes.length };
  },
  async ANOMALY_VERIFY(c, p, user) {
    need(user, ['OWNER', 'MANAGER']);
    const v = z.object({ id: z.string(), note: z.string().min(3), title: z.string().optional(), severity: z.enum(['INFO', 'WARNING', 'CRITICAL']).optional() }).parse(p);
    await c.query(`INSERT INTO anomaly(rule_code,severity,title,detail,dedupe_key,status,verified_by,verified_at,verify_note) VALUES ($1,$2,$3,$4,$5,'VERIFIED',$6,now(),$7)
      ON CONFLICT (dedupe_key) DO UPDATE SET status='VERIFIED', verified_by=EXCLUDED.verified_by, verified_at=now(), verify_note=EXCLUDED.verify_note`,
      [v.id.replace(/^AN-/, '').split('-')[0], v.severity || 'WARNING', v.title || v.id, v.note, v.id, user.id, v.note]);
    await audit(c, user.id, 'UPDATE', 'anomaly', `Anomali ${v.id} diverifikasi: ${v.note}`, v.id);
    return {};
  },
};

/** Order dari website publik (tanpa login). */
export async function publicOrder(p, req) {
  const v = z.object({ name: z.string().min(2).max(80), phone: z.string().min(8).max(20), product: uuid, qty: z.number().int().positive().max(1000), pickup: z.string(), address: z.string().max(300).optional(), note: z.string().max(300).optional() }).parse(p);
  return tx(null, async c => {
    const prod = (await c.query('SELECT p.*, v.available_stock FROM product p JOIN v_product_public v ON v.id=p.id WHERE p.id=$1', [v.product])).rows[0];
    if (!prod) throw new ActionError('Produk tidak tersedia.');
    if (v.qty < prod.min_order) throw new ActionError(`Minimum order ${prod.min_order} ekor.`);
    if (Number(prod.available_stock) <= 0) throw new ActionError('Stok habis.');
    const cust = (await c.query(`INSERT INTO customer(name,phone,type,address) VALUES ($1,$2,'Website',$3) RETURNING id`, [v.name, v.phone, v.address || null])).rows[0].id;
    const code = 'ORD-' + String((await c.query("SELECT nextval('order_code_seq') n")).rows[0].n).padStart(4, '0');
    const est = v.qty * Number(prod.avg_weight_kg) * Number(prod.price_per_kg);
    const cy = prod.stock_source === 'POPULATION' ? (await c.query(`SELECT id FROM cycle WHERE status='ACTIVE' LIMIT 1`)).rows[0] : null;
    const o = await c.query(`INSERT INTO "order"(code,customer_id,source,status,pickup_date,address,note,total_est) VALUES ($1,$2,'WEBSITE','NEW',$3,$4,$5,$6) RETURNING id`, [code, cust, v.pickup, v.address || null, v.note || null, est]);
    await c.query(`INSERT INTO order_item(order_id,product_id,cycle_id,qty,price_per_kg) VALUES ($1,$2,$3,$4,$5)`, [o.rows[0].id, prod.id, cy?.id || null, v.qty, prod.price_per_kg]);
    await audit(c, null, 'CREATE', 'order', `Order ${code} masuk dari website — ${v.name}, ${v.qty} ekor ${prod.name}`, o.rows[0].id, null, null, req);
    await notify(c, ['OWNER', 'ADMIN'], 'new_order', `Order baru ${code} dari website`, `${v.name} — ${v.qty} ekor ${prod.name}`, '/penjualan');
    return { code, productName: prod.name, qty: v.qty, pickup: v.pickup, estTotal: est };
  });
}

export async function runAction(type, payload, user, file, req) {
  const fn = ACTIONS[type];
  if (!fn) throw new ActionError('Aksi tidak dikenal: ' + type, 404);
  return tx(user, c => fn(c, payload, user, file, req));
}
/** Menjalankan satu aksi di dalam transaksi yang sudah terbuka (dipakai papan.js). */
export async function jalankanDalam(c, type, payload, user) {
  return ACTIONS[type](c, payload, user, null, null);
}
export { ActionError, saveAttachment };
