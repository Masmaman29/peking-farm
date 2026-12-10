-- =====================================================================
-- 032 — MEMPERBAIKI TANGGAL DOD YANG SALAH KETIK
-- Permintaan Abdur, 10 Desember 2026.
--
-- Tanggal DOD dikunci bersama jumlah dan harga DOD sejak migrasi 001,
-- karena tanggal itulah yang menentukan umur bebek, jatah pakan harian,
-- perkiraan panen, dan pembebanan biaya per ekor-hari. Kalau bebas
-- diubah, FCR dan HPP batch lama ikut bergeser tanpa jejak.
--
-- Tapi salah ketik tanggal di hari pertama itu wajar. Sampai sekarang
-- satu-satunya jalan keluar adalah menutup batch lalu membuat batch
-- baru — yang meninggalkan batch tertutup palsu dengan kerugian sebesar
-- modal DOD, dan memutus riwayat kandang.
--
-- Jalan keluar di sini: satu jendela sempit dan bisa diperiksa.
--   * jumlah dan harga DOD tetap terkunci selamanya, tanpa pengecualian;
--   * tanggal DOD hanya boleh berubah kalau kode aplikasi lebih dulu
--     menyalakan penanda pf.ubah_dod berisi id siklus yang bersangkutan;
--   * penanda itu hanya dinyalakan oleh action CYCLE_DOD_DATE, yang
--     sebelumnya memastikan batch masih bersih — belum ada catatan
--     pakan, belum ada timbangan, belum ada panen atau pindah kandang;
--   * penanda bersifat lokal transaksi, jadi mati sendiri begitu
--     transaksinya selesai;
--   * barisan DOD_IN di ledger populasi ikut digeser tanggalnya, kalau
--     tidak, populasi pada hari-hari di antaranya jadi nol. Hanya kolom
--     tanggal yang boleh ikut berubah; jumlah ekor tidak.
-- =====================================================================

-- --- 1. Kunci siklus: jumlah & harga tetap mati, tanggal punya jendela ---
CREATE OR REPLACE FUNCTION fn_cycle_lock_guard() RETURNS trigger AS $$
DECLARE izin text;
BEGIN
  IF OLD.locked AND (NEW.dod_qty <> OLD.dod_qty OR NEW.dod_price <> OLD.dod_price) THEN
    RAISE EXCEPTION 'Jumlah/harga DOD siklus % terkunci. Ajukan koreksi ke OWNER.', OLD.code
      USING ERRCODE='integrity_constraint_violation';
  END IF;

  IF OLD.locked AND NEW.dod_date IS DISTINCT FROM OLD.dod_date THEN
    izin := current_setting('pf.ubah_dod', true);
    IF izin IS NULL OR izin <> OLD.id::text THEN
      RAISE EXCEPTION 'Tanggal DOD siklus % terkunci. Pakai tombol Ubah tanggal DOD selagi batch belum ada catatan pakan, timbangan, atau panen.', OLD.code
        USING ERRCODE='integrity_constraint_violation';
    END IF;
  END IF;

  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- --- 2. Ledger populasi: tetap append-only, kecuali tanggal baris DOD_IN ---
CREATE OR REPLACE FUNCTION fn_poptx_append_only() RETURNS trigger AS $$
DECLARE izin text; lama jsonb; baru jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Tabel population_tx bersifat append-only (DELETE). Gunakan transaksi koreksi.'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  izin := current_setting('pf.ubah_dod', true);
  IF izin IS NULL OR izin <> OLD.cycle_id::text OR OLD.type <> 'DOD_IN' THEN
    RAISE EXCEPTION 'Tabel population_tx bersifat append-only (UPDATE). Gunakan transaksi koreksi.'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  -- Hanya tanggalnya yang boleh bergeser. Dibandingkan sebagai jsonb supaya
  -- kolom yang ditambahkan nanti ikut terjaga tanpa perlu diingat di sini.
  lama := to_jsonb(OLD) - 'occurred_at';
  baru := to_jsonb(NEW) - 'occurred_at';
  IF lama IS DISTINCT FROM baru THEN
    RAISE EXCEPTION 'Pada baris DOD hanya tanggalnya yang boleh diperbaiki; jumlah ekor dan kandangnya tidak.'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_poptx_ro ON population_tx;
CREATE TRIGGER trg_poptx_ro
  BEFORE UPDATE OR DELETE ON population_tx
  FOR EACH ROW EXECUTE FUNCTION fn_poptx_append_only();
