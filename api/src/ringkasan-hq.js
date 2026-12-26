/* Ringkasan baca-saja untuk dasbor kantor pusat (HQ AR-GRUP).

   Satu alamat, GET saja, tanpa kata sandi atau token bersama. Server HQ
   menandatangani tiap permintaan dengan kunci privat yang hanya ada di sana;
   di sini cukup kunci publiknya untuk memeriksa. Kunci publik bukan rahasia:
   tidak bisa dipakai membuat tanda tangan. Tanda tangan berlaku beberapa menit,
   hanya untuk AR-FARM, dan hanya membuka ringkasan ini (bukan sesi login).
   Semua query berjalan di transaksi READ ONLY.

   Yang dikirim hanya angka jumlah. Tidak ada nama pelanggan, vendor, atau
   karyawan. Rumusnya memakai view dan syarat yang sama dengan bootstrap.js,
   supaya angka di HQ tidak berbeda dari layar AR-FARM. */
import crypto from 'node:crypto';
import { pool } from './db.js';

export const RUTE_HQ = '/api/v1/integrasi/ringkasan';
/* Kunci publik server HQ (Ed25519, SPKI base64). Dikosongkan = alamat ini mati. */
const KUNCI_PUBLIK_HQ = 'MCowBQYDK2VwAyEAMYuxkZfalwCdsUMksnufoTFqueDLtIHJumyCI2CTV04=';
const TOLERANSI = 5 * 60_000;

/** 503 = belum dipasang, 401 = tanda tangan salah atau kedaluwarsa, null = boleh. */
export function periksaTanda(headers, kunci = KUNCI_PUBLIK_HQ, sekarang = Date.now()) {
  if (!kunci) return 503;
  const waktu = headers['x-hq-waktu'], tanda = headers['x-hq-tanda'];
  if (typeof waktu !== 'string' || typeof tanda !== 'string' || !/^\d{13}$/.test(waktu) || Math.abs(sekarang - Number(waktu)) > TOLERANSI) return 401;
  const publik = crypto.createPublicKey({ key: Buffer.from(kunci, 'base64'), format: 'der', type: 'spki' });
  return crypto.verify(null, Buffer.from(`hq-ringkasan:v1:ar-farm:${waktu}`), publik, Buffer.from(tanda, 'base64url')) ? null : 401;
}

const HARI = `(now() AT TIME ZONE 'Asia/Jakarta')::date`;
const tgl = k => `(${k} AT TIME ZONE 'Asia/Jakarta')::date`;
const BULAN = `date_trunc('month', ${HARI})::date`;
const BULAN_LALU = `(${BULAN} - interval '1 month')::date`;
/* Tanggal yang sama bulan lalu, tidak melewati akhir bulan itu. */
const LALU_AKHIR = `LEAST(${BULAN_LALU} + (${HARI} - ${BULAN}), ${BULAN} - 1)`;

export async function buatRingkasan(client) {
  const satu = async sql => (await client.query(sql)).rows[0];
  const waktu = await satu(`SELECT to_char(${HARI},'YYYY-MM-DD') hari, to_char(${HARI},'YYYY-MM') bulan`);
  /* Batch yang dihitung sama dengan layar Modal Berjalan: aktif dan masih berisi. */
  const ternak = await satu(`
    WITH aktif AS (SELECT c.id, c.dod_qty, c.dod_price FROM cycle c WHERE c.status='ACTIVE'
                    AND EXISTS (SELECT 1 FROM v_population v WHERE v.cycle_id=c.id AND v.population>0))
    SELECT (SELECT count(*) FROM aktif)::int AS batch,
           (SELECT count(DISTINCT barn_id) FROM v_batch_aktif)::int AS kandang,
           (SELECT COALESCE(SUM(population),0) FROM v_batch_aktif)::int AS populasi,
           (SELECT COALESCE(SUM(dod_qty),0) FROM aktif)::int AS dod,
           (SELECT COALESCE(SUM(dod_qty*dod_price),0) FROM aktif)::float8 AS modal_dod,
           (SELECT COALESCE(SUM(p.biaya),0) FROM v_cycle_pakan p JOIN aktif a ON a.id=p.cycle_id)::float8 AS modal_pakan,
           (SELECT COALESCE(SUM(e.amount),0) FROM expense e JOIN aktif a ON a.id=e.cycle_id
             WHERE e.status='APPROVED' AND e.deleted_at IS NULL)::float8 AS modal_lain,
           (SELECT COALESCE(SUM(o.overhead),0) FROM v_cycle_overhead o JOIN aktif a ON a.id=o.cycle_id)::float8 AS modal_overhead`);
  const mati = await satu(`
    SELECT COALESCE(SUM(m.qty) FILTER (WHERE ${tgl('m.occurred_at')} = ${HARI}),0)::int AS hari_ini,
           COALESCE(SUM(m.qty),0)::int AS bulan_ini
      FROM mortality m
     WHERE m.deleted_at IS NULL AND m.status<>'SUPERSEDED' AND ${tgl('m.occurred_at')} BETWEEN ${BULAN} AND ${HARI}`);
  const pakan = await satu(`
    SELECT COALESCE(SUM(qty_kg) FILTER (WHERE (type='PURCHASE' AND status='APPROVED') OR (type='USAGE' AND status IN ('RECORDED','APPROVED')) OR (type='ADJUSTMENT' AND status='APPROVED')),0)::float8 AS stok_kg,
           COALESCE(-SUM(qty_kg) FILTER (WHERE type='USAGE' AND status IN ('RECORDED','APPROVED') AND ${tgl('occurred_at')} BETWEEN ${HARI}-7 AND ${HARI}-1),0)::float8 AS pakai_kg,
           count(DISTINCT ${tgl('occurred_at')}) FILTER (WHERE type='USAGE' AND status IN ('RECORDED','APPROVED') AND ${tgl('occurred_at')} BETWEEN ${HARI}-7 AND ${HARI}-1)::int AS pakai_hari
      FROM feed_transaction WHERE deleted_at IS NULL`);
  /* Omzet = uang yang sudah diterima (tabel sale), tanpa order yang dibatalkan atau dikembalikan. */
  const omzet = await satu(`
    SELECT SUM(s.amount) FILTER (WHERE ${tgl('s.paid_at')} BETWEEN ${BULAN} AND ${HARI})::float8 AS bulan_ini,
           SUM(s.amount) FILTER (WHERE ${tgl('s.paid_at')} BETWEEN ${BULAN_LALU} AND ${LALU_AKHIR})::float8 AS bulan_lalu,
           SUM(s.amount) FILTER (WHERE ${tgl('s.paid_at')} = ${HARI}-1)::float8 AS kemarin
      FROM sale s JOIN "order" o ON o.id=s.order_id
     WHERE o.status<>'CANCELLED' AND o.payment_status<>'REFUNDED'`);
  const perHari = pakan.pakai_hari ? pakan.pakai_kg / pakan.pakai_hari : null;
  return {
    versi: 1, sumber: 'ar-farm', dibaca: new Date().toISOString(), hari: waktu.hari, bulan: waktu.bulan,
    /* null = tidak ada penjualan tercatat pada periode itu. */
    omzet: { bulan_ini: omzet.bulan_ini, bulan_lalu_periode_sama: omzet.bulan_lalu, kemarin: omzet.kemarin },
    ternak: { batch_aktif: ternak.batch, kandang_terisi: ternak.kandang, populasi: ternak.populasi, dod_masuk: ternak.dod, mati_hari_ini: mati.hari_ini, mati_bulan_ini: mati.bulan_ini },
    pakan: { stok_kg: pakan.stok_kg, pakai_kg_per_hari: perHari, cukup_hari: perHari ? Math.floor(Math.max(0, pakan.stok_kg) / perHari) : null },
    modal_berjalan: { total: ternak.modal_dod + ternak.modal_pakan + ternak.modal_lain + ternak.modal_overhead, dod: ternak.modal_dod, pakan: ternak.modal_pakan, lain: ternak.modal_lain, overhead: ternak.modal_overhead },
  };
}

export function pasangRingkasanHq(app) {
  app.get(RUTE_HQ, { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const tolak = periksaTanda(req.headers);
    if (tolak) return reply.code(tolak).send(tolak === 503 ? { code: 'BELUM_AKTIF', message: 'Ringkasan untuk HQ belum diaktifkan.' } : { code: 'UNAUTHENTICATED', message: 'Tanda tangan tidak valid.' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const hasil = await buatRingkasan(client);
      await client.query('COMMIT');
      reply.header('cache-control', 'no-store');
      return hasil;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  });
}
