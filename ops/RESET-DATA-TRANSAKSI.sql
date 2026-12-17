-- =====================================================================
-- RESET DATA TRANSAKSI AR-FARM — mulai dari nol
-- =====================================================================
-- Yang DIHAPUS  : siklus, populasi, kematian, pakan, timbang, biaya,
--                 penjualan, order, persetujuan, foto, jejak audit,
--                 anomali, notifikasi.
-- Yang DISIMPAN : farm, kandang, akun pengguna, pengaturan master,
--                 jenis pakan, barang inventaris, produk, pelanggan.
--
-- TIDAK BISA DIBATALKAN. Tidak ada backup.
--
-- Cara jalan (wajib pakai kata konfirmasi):
--   psql -v konfirmasi=MULAI-DARI-NOL -f RESET-DATA-TRANSAKSI.sql
--
-- Tanpa kata konfirmasi yang benar, skrip berhenti tanpa menghapus apa pun.
-- =====================================================================

\set ON_ERROR_STOP on
\if :{?konfirmasi}
\else
  \set konfirmasi 'KOSONG'
\endif

BEGIN;

SELECT set_config('pf.konfirmasi', :'konfirmasi', true);

DO $$
BEGIN
  IF current_setting('pf.konfirmasi', true) IS DISTINCT FROM 'MULAI-DARI-NOL' THEN
    RAISE EXCEPTION
      'Dibatalkan: kata konfirmasi salah. Jalankan dengan -v konfirmasi=MULAI-DARI-NOL';
  END IF;
END $$;

-- Hitungan sebelum dihapus, supaya terlihat di layar apa yang hilang.
\echo '--- Jumlah baris SEBELUM reset ---'
SELECT 'siklus' AS tabel, count(*) FROM cycle
UNION ALL SELECT 'populasi',      count(*) FROM population_tx
UNION ALL SELECT 'kematian',      count(*) FROM mortality
UNION ALL SELECT 'pakan',         count(*) FROM feed_transaction
UNION ALL SELECT 'timbang',       count(*) FROM weight_record
UNION ALL SELECT 'timbang/ekor',  count(*) FROM weight_sample
UNION ALL SELECT 'biaya',         count(*) FROM expense
UNION ALL SELECT 'penjualan',     count(*) FROM sale
UNION ALL SELECT 'order',         count(*) FROM "order"
UNION ALL SELECT 'campur pakan',  count(*) FROM feed_mix
UNION ALL SELECT 'foto',          count(*) FROM attachment
UNION ALL SELECT 'jejak audit',   count(*) FROM audit_log
ORDER BY 1;

-- TRUNCATE sengaja dipakai, bukan DELETE: tabel-tabel ini punya trigger
-- append-only yang menolak DELETE. TRUNCATE tidak memicu trigger itu.
TRUNCATE TABLE
  cycle,
  cycle_hpp_snapshot,
  cycle_hpp_correction,
  population_tx,
  mortality,
  feed_transaction,
  feed_stock_opname,
  weight_record,
  weight_sample,
  health_record,
  barn_condition,
  expense,
  inventory_tx,
  feed_mix,
  feed_mix_item,
  "order",
  order_item,
  sale,
  approval,
  correction_request,
  attachment,
  audit_log,
  anomaly,
  notification,
  password_reset
RESTART IDENTITY;

-- Rantai jejak audit dimulai ulang dari kosong.
UPDATE audit_chain_head SET hash = NULL WHERE id = 1;

\echo '--- Jumlah baris SESUDAH reset (semua harus 0) ---'
SELECT 'siklus' AS tabel, count(*) FROM cycle
UNION ALL SELECT 'populasi',      count(*) FROM population_tx
UNION ALL SELECT 'kematian',      count(*) FROM mortality
UNION ALL SELECT 'pakan',         count(*) FROM feed_transaction
UNION ALL SELECT 'timbang',       count(*) FROM weight_record
UNION ALL SELECT 'timbang/ekor',  count(*) FROM weight_sample
UNION ALL SELECT 'biaya',         count(*) FROM expense
UNION ALL SELECT 'penjualan',     count(*) FROM sale
UNION ALL SELECT 'order',         count(*) FROM "order"
UNION ALL SELECT 'campur pakan',  count(*) FROM feed_mix
UNION ALL SELECT 'foto',          count(*) FROM attachment
UNION ALL SELECT 'jejak audit',   count(*) FROM audit_log
ORDER BY 1;

\echo '--- Yang masih tersimpan (harus TIDAK nol) ---'
SELECT 'farm' AS tabel, count(*) FROM farm
UNION ALL SELECT 'kandang',       count(*) FROM barn
UNION ALL SELECT 'akun pengguna', count(*) FROM app_user
UNION ALL SELECT 'pengaturan',    count(*) FROM master_config
UNION ALL SELECT 'jenis pakan',   count(*) FROM feed
UNION ALL SELECT 'inventaris',    count(*) FROM inventory
UNION ALL SELECT 'produk',        count(*) FROM product
UNION ALL SELECT 'pelanggan',     count(*) FROM customer
ORDER BY 1;

COMMIT;

\echo ''
\echo 'Reset selesai. Buka aplikasi, lalu buat siklus baru dari Pengaturan > Siklus.'
