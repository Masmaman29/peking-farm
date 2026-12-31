/* Jatah pakan hari ini per kandang, dikirim n8n ke grup Telegram kandang
   setiap pagi dan sore (diminta Abdur 31 Des 2026).

   Hanya baca, dan hanya jatah pakan: tidak ada uang, orang, atau riwayat.
   Kuncinya sama dengan laporan papan.

   Umur dihitung dari tanggal farm, bukan CURRENT_DATE. Kiriman pagi berangkat
   sebelum pukul 07.00 WIB, saat tanggal UTC masih hari kemarin. */
import { rows, config } from './db.js';
import { periksaKunci } from './papan.js';

export const RUTE_JATAH = '/api/v1/integrasi/jatah';

/* Aturan Abdur 31 Des 2026: umur 1-12 hari starter, di atasnya campuran.
   Batas yang sama dipakai layar di web/core.js (pakaiResep). */
export const UMUR_STARTER = 12;

/** Jatah per sesi dalam kg yang benar-benar diberikan. Campuran = kering + nasi aking. */
export function hitungJatah(b, pakem, rasioBasah) {
  const r = (b.feed_plan || pakem).find(x => b.umur >= +x[0] && b.umur <= +x[1]);
  const jenis = b.umur <= UMUR_STARTER ? 'starter' : 'campuran';
  const gram = r ? +r[2] : null;
  const kering = gram > 0 ? gram * b.population / 2000 : null;
  if (kering == null || (jenis === 'campuran' && rasioBasah == null)) return { jenis, kg: null };
  return { jenis, kg: Math.round(kering * (jenis === 'campuran' ? 1 + rasioBasah : 1) * 10) / 10 };
}

export async function jatahHariIni() {
  const [cfg, batch, resep] = await Promise.all([
    config(),
    rows(`SELECT v.code, v.barn_name, v.population::int AS population, c.feed_plan, h.hari::text AS tanggal, (h.hari - c.dod_date) + 1 AS umur
            FROM v_batch_aktif v JOIN cycle c ON c.id = v.cycle_id
            CROSS JOIN (SELECT (now() AT TIME ZONE fn_zona_waktu())::date AS hari) h
           WHERE v.population > 0`),
    rows(`SELECT SUM(bagian) FILTER (WHERE dicampur_awal)::float8 AS kering,
                 COALESCE(SUM(bagian) FILTER (WHERE NOT dicampur_awal), 0)::float8 AS basah FROM v_resep_aktif`)
  ]);
  const rasio = resep[0]?.kering > 0 ? resep[0].basah / resep[0].kering : null;
  const kandang = batch.map(b => ({
    kandang: b.barn_name.trim().replace(/\s+/g, ' ').replace(/^kandang\b/i, 'Kandang'),
    batch: b.code, umur: b.umur, ekor: b.population, ...hitungJatah(b, cfg.pakem_pakan || [], rasio)
  })).sort((a, b) => a.kandang.localeCompare(b.kandang, 'id', { numeric: true }));
  return { tanggal: batch[0]?.tanggal || null, umur_starter: UMUR_STARTER, kandang };
}

export function pasangJatah(app) {
  app.get(RUTE_JATAH, { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const tolak = periksaKunci(req.headers);
    if (tolak) return reply.code(tolak).send({ code: tolak === 503 ? 'BELUM_AKTIF' : 'UNAUTHENTICATED', message: tolak === 503 ? 'Jatah pakan belum diaktifkan.' : 'Kunci tidak valid.' });
    return { ok: true, hasil: await jatahHariIni() };
  });
}
