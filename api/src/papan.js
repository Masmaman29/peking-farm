/* Laporan papan kandang dari Telegram (diminta Abdur 31 Des 2026).

   Alurnya: foto papan di grup Telegram -> dibaca Claude -> rekap ke OWNER ->
   OWNER menekan YA -> n8n memanggil alamat ini. Alamat ini tidak bisa membaca
   data peternakan; dia hanya mencatat satu papan dan menjawab apa yang dicatat.

   Kunci masuknya acak 256 bit dan hanya ada di server n8n. Di sini cukup
   sidiknya (SHA-256), yang tidak bisa dibalik menjadi kunci. Dikosongkan =
   alamat ini mati.

   uji:true menjalankan semuanya lalu membatalkannya. Rekap yang dilihat OWNER
   dibuat dari hasil uji itu, jadi yang disetujui sama dengan yang dicatat. */
import crypto from 'node:crypto';
import { z } from 'zod';
import { tx, audit } from './db.js';
import { ActionError, jalankanDalam, saveAttachment } from './actions.js';

export const RUTE_PAPAN = '/api/v1/integrasi/papan';
const SIDIK_KUNCI = 'd8a464af0f9642e78a4a24cc854dc1d9051c87317e5db26bf6ac9cafb49eb4dc';

/** 503 = belum dipasang, 401 = kunci salah, null = boleh. */
export function periksaKunci(headers, sidik = SIDIK_KUNCI) {
  if (!sidik) return 503;
  const m = /^Bearer ([0-9a-f]{64})$/.exec(String(headers.authorization || ''));
  if (!m) return 401;
  const punya = crypto.createHash('sha256').update(m[1]).digest();
  return crypto.timingSafeEqual(punya, Buffer.from(sidik, 'hex')) ? null : 401;
}

// Tanda < dan > dibuang: teks ini tampil di layar aplikasi.
const teks = n => z.string().max(n).nullish().transform(v => v?.replace(/[<>]/g, '').trim() || null);
const kg = z.number().positive().max(2000).nullish();
const ekor = z.number().int().nonnegative().max(500).nullish();
export const SKEMA = z.object({
  papan_id: z.string().regex(/^[0-9a-f]{20}$/),
  uji: z.boolean(),
  kandang: z.string().trim().min(1).max(20),
  tanggal: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  jenis_pakan: z.enum(['STARTER', 'GROWER', 'FINISHER']).nullish(),
  /* Arti angka pagi/sore di papan. 'kering' = campuran kering saja,
     'campuran' = sudah termasuk bahan yang dicampur saat pemberian. */
  arti_pakan: z.enum(['kering', 'campuran']).nullish(),
  pagi_kg: kg, sore_kg: kg, sisa_kg: z.number().nonnegative().max(2000).nullish(),
  vitamin: teks(120), obat: teks(120),
  mati: ekor, sakit: ekor,
  air: z.enum(['Lancar', 'Tersendat', 'Kosong']).nullish(),
  alas: z.enum(['Kering', 'Agak lembab', 'Basah']).nullish(),
  tempat_minum: teks(120), kondisi: teks(200), petugas: teks(60),
  foto_base64: z.string().max(12_000_000).nullish(),
}).strict();

async function cariKandang(c, tulis) {
  const semua = (await c.query('SELECT id, code, name FROM barn WHERE is_active ORDER BY code')).rows;
  const kunci = tulis.toUpperCase().replace(/^KANDANG\s+/, '');
  let cocok = semua.filter(b => b.code.toUpperCase() === kunci);
  if (!cocok.length) cocok = semua.filter(b => b.name.toUpperCase().split(/\s+/).includes(kunci));
  if (cocok.length !== 1)
    throw new ActionError(`Kandang "${tulis}" di papan tidak cocok dengan satu kandang di aplikasi. Yang ada: ${semua.map(b => `${b.code} (${b.name})`).join(', ')}.`);
  return cocok[0];
}

/* Angka campuran penuh diubah ke campuran kering, karena FEED_USAGE menambah
   bahan campuran akhirnya sendiri. */
async function keKering(c, total) {
  const r = (await c.query(`
    SELECT SUM(ri.bagian) FILTER (WHERE ri.dicampur_awal)::float8 AS kering, SUM(ri.bagian)::float8 AS semua
      FROM feed_recipe r JOIN feed_recipe_item ri ON ri.recipe_id = r.id WHERE r.is_active`)).rows[0];
  return r?.kering && r?.semua ? Math.round(total * r.kering / r.semua * 1000) / 1000 : total;
}

class Batal extends Error { constructor(hasil) { super('uji'); this.hasil = hasil; } }

export async function catatPapan(mentah, req = null) {
  const v = SKEMA.parse(mentah);
  const foto = v.foto_base64 ? Buffer.from(v.foto_base64, 'base64') : null;
  try {
    return await tx(null, async c => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['papan:' + v.papan_id]);
      const lama = (await c.query('SELECT hasil FROM papan_laporan WHERE papan_id=$1', [v.papan_id])).rows[0];
      if (lama) return { ...lama.hasil, sudah_pernah: true };

      const owner = (await c.query(`SELECT id, name, role, barn_id FROM app_user WHERE role='OWNER' AND is_active ORDER BY created_at LIMIT 1`)).rows[0];
      if (!owner) throw new ActionError('Akun OWNER aktif tidak ditemukan.');
      const kd = await cariKandang(c, v.kandang);
      // Satu kandang satu antrean, supaya dua papan tidak saling mendahului.
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['papan-kandang:' + kd.id]);

      const h = (await c.query(`
        SELECT $1::date > (now() AT TIME ZONE fn_zona_waktu())::date AS depan,
               fn_hari_mundur(($1::date + TIME '12:00') AT TIME ZONE fn_zona_waktu()) AS mundur,
               fn_batas_backdate() AS batas,
               LEAST(now(), ($1::date + TIME '12:00') AT TIME ZONE fn_zona_waktu()) AS saat`, [v.tanggal])).rows[0];
      if (h.depan) throw new ActionError(`Tanggal di papan (${v.tanggal}) di masa depan.`);
      if (+h.mundur > +h.batas) throw new ActionError(`Tanggal di papan (${v.tanggal}) sudah lewat ${h.mundur} hari, batasnya ${h.batas} hari.`);
      const cy = (await c.query(`
        SELECT cy.id, cy.code, cy.dod_date FROM cycle cy JOIN v_population p ON p.cycle_id=cy.id AND p.barn_id=$1
         WHERE cy.status='ACTIVE' AND p.population>0 ORDER BY cy.dod_date LIMIT 1`, [kd.id])).rows[0];
      if (!cy) throw new ActionError(`Tidak ada ternak di ${kd.name}. Mulai batch baru dulu di kandang itu.`);
      const pra = (await c.query('SELECT $1::date < $2::date AS pra', [v.tanggal, cy.dod_date])).rows[0].pra;
      if (pra) throw new ActionError(`Tanggal di papan (${v.tanggal}) sebelum batch ${cy.code} masuk kandang.`);

      const dicatat = [], dilewati = [];
      const HARI = k => `(${k} AT TIME ZONE fn_zona_waktu())::date = $2::date`;
      /* Tiap bagian berdiri sendiri: satu yang ditolak aturan aplikasi tidak
         membuang bagian lain, tetapi selalu disebut di jawaban. */
      const bagian = async (nama, fn) => {
        await c.query('SAVEPOINT bagian');
        try {
          dicatat.push(await fn());
          await c.query('RELEASE SAVEPOINT bagian');
        } catch (e) {
          await c.query('ROLLBACK TO SAVEPOINT bagian');
          if (!(e instanceof ActionError) && !/^(23|P0|42501)/.test(e.code || '')) throw e;
          dilewati.push(`${nama}: ${e.message}`);
        }
      };

      for (const [sesi, angka] of [['PAGI', v.pagi_kg], ['SORE', v.sore_kg]]) {
        if (!angka) continue;
        await bagian(`Pakan ${sesi.toLowerCase()} ${angka} kg`, async () => {
          if (!v.jenis_pakan) throw new ActionError('jenis pakan di papan tidak terbaca.');
          const ada = (await c.query(`SELECT -qty_kg AS kg FROM feed_transaction WHERE barn_id=$1 AND type='USAGE' AND sesi=$3
            AND deleted_at IS NULL AND status<>'SUPERSEDED' AND ${HARI('occurred_at')} LIMIT 1`, [kd.id, v.tanggal, sesi])).rows[0];
          if (ada) throw new ActionError(`sudah ada di aplikasi (${+ada.kg} kg).`);
          if (!(await c.query('SELECT 1 FROM feed WHERE type=$1', [v.jenis_pakan])).rows.length) throw new ActionError(`pakan ${v.jenis_pakan} belum ada di aplikasi.`);
          let isi = angka;
          if (v.jenis_pakan !== 'STARTER') {
            if (!v.arti_pakan) throw new ActionError('belum ditetapkan apakah angka papan sudah termasuk nasi aking.');
            if (v.arti_pakan === 'campuran') isi = await keKering(c, angka);
          }
          const r = await jalankanDalam(c, 'FEED_USAGE', { kg: isi, barn: kd.code, feedType: v.jenis_pakan, sesi, tanggal: v.tanggal }, owner);
          return `Pakan ${sesi.toLowerCase()} ${v.jenis_pakan.toLowerCase()}: ${r.totalKg} kg` +
            (r.tambahan.length ? ` (kering ${isi} kg, ${r.tambahan.map(t => `${t.nama} ${t.qty} ${t.unit}`).join(', ')})` : '');
        });
      }

      if (v.mati) await bagian(`Mati ${v.mati} ekor`, async () => {
        const ada = +(await c.query(`SELECT COALESCE(SUM(qty),0) n FROM mortality WHERE barn_id=$1 AND kind='MATI' AND deleted_at IS NULL
          AND status<>'SUPERSEDED' AND ${HARI('occurred_at')}`, [kd.id, v.tanggal])).rows[0].n;
        if (ada) throw new ActionError(`tanggal itu sudah tercatat mati ${ada} ekor di aplikasi.`);
        /* Papan tidak punya kolom penyebab, dan foto bangkainya tidak ada.
           Buktinya foto papan dan persetujuan OWNER. */
        const pop = +(await c.query('SELECT population n FROM v_population WHERE cycle_id=$1 AND barn_id=$2', [cy.id, kd.id])).rows[0].n;
        if (v.mati > pop) throw new ActionError(`melebihi populasi kandang (${pop} ekor).`);
        await c.query(`INSERT INTO mortality(cycle_id,barn_id,qty,cause,kind,note,occurred_at,created_by)
          VALUES ($1,$2,$3,'Belum diketahui','MATI','Dari papan kandang',$4,$5)`, [cy.id, kd.id, v.mati, h.saat, owner.id]);
        return `Mati ${v.mati} ekor`;
      });

      const sehat = async (tipe, label, item, dosis = null) => bagian(label, async () => {
        const ada = (await c.query(`SELECT 1 FROM health_record WHERE barn_id=$1 AND type=$3 AND item=$4 AND deleted_at IS NULL AND ${HARI('occurred_at')}`,
          [kd.id, v.tanggal, tipe, item])).rows.length;
        if (ada) throw new ActionError('sudah ada di aplikasi.');
        await c.query(`INSERT INTO health_record(cycle_id,barn_id,type,item,dose,note,occurred_at,created_by)
          VALUES ($1,$2,$3,$4,$5,'Dari papan kandang',$6,$7)`, [cy.id, kd.id, tipe, item, dosis, h.saat, owner.id]);
        return label;
      });
      if (v.vitamin) await sehat('VITAMIN', `Vitamin: ${v.vitamin}`, v.vitamin);
      if (v.obat) await sehat('TREATMENT', `Obat: ${v.obat}`, v.obat);
      if (v.sakit) await sehat('OBSERVATION', `Sakit atau pincang ${v.sakit} ekor`, `Sakit atau pincang ${v.sakit} ekor`);

      if (v.air || v.alas || v.tempat_minum || v.kondisi) await bagian('Kondisi kandang', async () => {
        const catatan = [v.tempat_minum && `Tempat minum: ${v.tempat_minum}`, v.kondisi && `Kondisi: ${v.kondisi}`, 'dari papan'].filter(Boolean).join('. ');
        const ada = (await c.query(`SELECT 1 FROM barn_condition WHERE barn_id=$1 AND note=$3 AND ${HARI('occurred_at')}`, [kd.id, v.tanggal, catatan])).rows.length;
        if (ada) throw new ActionError('sudah ada di aplikasi.');
        // Suhu, kelembapan, dan perilaku tidak ada di papan, jadi dikosongkan, bukan dikarang.
        await c.query(`INSERT INTO barn_condition(cycle_id,barn_id,litter,water,note,occurred_at,created_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`, [cy.id, kd.id, v.alas || null, v.air || null, catatan, h.saat, owner.id]);
        return `Kondisi kandang: ${[v.tempat_minum && `tempat minum ${v.tempat_minum}`, v.kondisi].filter(Boolean).join(', ') || [v.air, v.alas].filter(Boolean).join(', ')}`;
      });

      if (v.sisa_kg != null) dicatat.push(`Sisa pakan ${v.sisa_kg} kg (disimpan sebagai catatan papan, tidak mengurangi pakan terpakai)`);

      const hasil = { kandang: kd.name, batch: cy.code, tanggal: v.tanggal, dicatat, dilewati };
      if (v.uji) throw new Batal({ ...hasil, uji: true });
      if (!dicatat.length) throw new ActionError(`Tidak ada yang bisa dicatat. ${dilewati.join(' ')}`);

      const { foto_base64: _buang, uji: _uji, ...isi } = v;
      const id = (await c.query(`INSERT INTO papan_laporan(papan_id,barn_id,tanggal,petugas,isi,hasil,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [v.papan_id, kd.id, v.tanggal, v.petugas, isi, hasil, owner.id])).rows[0].id;
      await audit(c, owner.id, 'CREATE', 'papan_laporan',
        `Laporan papan ${kd.name} tanggal ${v.tanggal}, petugas ${v.petugas || 'tidak tertulis'}, dibaca Claude dan disetujui OWNER lewat Telegram — ${dicatat.join('; ')}`, id, null, null, req);
      // Paling akhir: berkas foto ditulis hanya bila semua catatan sudah lolos.
      if (foto) await saveAttachment(c, { filename: 'papan.jpg', mimetype: 'image/jpeg', source: 'papan', toBuffer: async () => foto }, 'papan_laporan', id, 'papan', owner);
      return hasil;
    });
  } catch (e) {
    if (e instanceof Batal) return e.hasil;
    throw e;
  }
}

export function pasangPapan(app) {
  app.post(RUTE_PAPAN, { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const tolak = periksaKunci(req.headers);
    if (tolak) return reply.code(tolak).send(tolak === 503
      ? { code: 'BELUM_AKTIF', message: 'Laporan papan belum diaktifkan.' }
      : { code: 'UNAUTHENTICATED', message: 'Kunci tidak valid.' });
    return { ok: true, hasil: await catatPapan(req.body, req) };
  });
}
