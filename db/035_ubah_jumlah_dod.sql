-- =====================================================================
-- 035 — MEMPERBAIKI JUMLAH DOD YANG SALAH KETIK
-- Permintaan Abdur, 23 Desember 2026.
--
-- Migrasi 032 membuka jendela sempit untuk memperbaiki TANGGAL DOD, dan
-- sengaja membiarkan jumlah serta harga tetap terkunci selamanya. Itu
-- keputusan yang benar untuk harga — harga DOD adalah uang yang sudah
-- keluar, dan nilainya ada di nota.
--
-- Tapi JUMLAH ternyata terlalu ketat. Salah ketik jumlah ekor di hari
-- pertama sama wajarnya dengan salah ketik tanggal, dan akibatnya lebih
-- besar: seluruh hitungan per ekor — jatah pakan, mortalitas persen,
-- HPP per ekor, FCR — berdiri di atas angka itu. Satu-satunya jalan
-- keluar sampai sekarang adalah mencatat selisihnya sebagai kematian,
-- yang merusak data mortalitas selamanya, atau menutup batch sebagai
-- rugi penuh.
--
-- Jendela di sini dibuat dengan pola yang sama persis seperti 032:
--   * harga DOD tetap terkunci selamanya, tanpa pengecualian;
--   * jumlah DOD hanya boleh berubah kalau kode aplikasi lebih dulu
--     menyalakan penanda pf.ubah_dod_qty berisi id siklus;
--   * penanda itu hanya dinyalakan oleh action CYCLE_DOD_QTY, yang
--     sebelumnya memastikan batch masih bersih — belum ada catatan
--     pakan, belum ada timbangan, belum ada kematian, panen, atau
--     pindah kandang;
--   * penanda bersifat lokal transaksi, jadi mati sendiri begitu
--     transaksinya selesai;
--   * barisan DOD_IN di ledger populasi ikut diubah jumlahnya. Hanya
--     kolom jumlah yang boleh berubah; kandang dan tanggalnya tidak.
--
-- Dua penanda sengaja dipisah (pf.ubah_dod untuk tanggal,
-- pf.ubah_dod_qty untuk jumlah) supaya satu jendela tidak diam-diam
-- membuka yang lain. Tombol ubah tanggal tidak boleh bisa menggeser
-- jumlah ekor, dan sebaliknya.
-- =====================================================================

-- --- 1. Kunci siklus: harga tetap mati, tanggal & jumlah punya jendela ---
CREATE OR REPLACE FUNCTION fn_cycle_lock_guard() RETURNS trigger AS $$
DECLARE izin text;
BEGIN
  IF OLD.locked AND NEW.dod_price <> OLD.dod_price THEN
    RAISE EXCEPTION 'Harga DOD siklus % terkunci. Ajukan koreksi ke OWNER.', OLD.code
      USING ERRCODE='integrity_constraint_violation';
  END IF;

  IF OLD.locked AND NEW.dod_qty <> OLD.dod_qty THEN
    izin := current_setting('pf.ubah_dod_qty', true);
    IF izin IS NULL OR izin <> OLD.id::text THEN
      RAISE EXCEPTION 'Jumlah DOD siklus % terkunci. Pakai tombol Ubah jumlah DOD selagi batch belum ada catatan pakan, timbangan, kematian, atau panen.', OLD.code
        USING ERRCODE='integrity_constraint_violation';
    END IF;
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

-- --- 2. Ledger populasi: append-only, dua jendela sempit di baris DOD_IN ---
CREATE OR REPLACE FUNCTION fn_poptx_append_only() RETURNS trigger AS $$
DECLARE iz_tgl text; iz_qty text; lama jsonb; baru jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Tabel population_tx bersifat append-only (DELETE). Gunakan transaksi koreksi.'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  IF OLD.type <> 'DOD_IN' THEN
    RAISE EXCEPTION 'Tabel population_tx bersifat append-only (UPDATE). Gunakan transaksi koreksi.'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  iz_tgl := current_setting('pf.ubah_dod', true);
  iz_qty := current_setting('pf.ubah_dod_qty', true);

  -- Jendela tanggal: hanya occurred_at yang boleh bergeser.
  IF iz_tgl IS NOT NULL AND iz_tgl = OLD.cycle_id::text THEN
    lama := to_jsonb(OLD) - 'occurred_at';
    baru := to_jsonb(NEW) - 'occurred_at';
    IF lama IS DISTINCT FROM baru THEN
      RAISE EXCEPTION 'Pada baris DOD hanya tanggalnya yang boleh diperbaiki; jumlah ekor dan kandangnya tidak.'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- Jendela jumlah: hanya qty yang boleh berubah.
  IF iz_qty IS NOT NULL AND iz_qty = OLD.cycle_id::text THEN
    lama := to_jsonb(OLD) - 'qty';
    baru := to_jsonb(NEW) - 'qty';
    IF lama IS DISTINCT FROM baru THEN
      RAISE EXCEPTION 'Pada baris DOD hanya jumlah ekornya yang boleh diperbaiki; tanggal dan kandangnya tidak.'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.qty <= 0 THEN
      RAISE EXCEPTION 'Jumlah DOD harus lebih dari nol.'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Tabel population_tx bersifat append-only (UPDATE). Gunakan transaksi koreksi.'
    USING ERRCODE = 'integrity_constraint_violation';
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_poptx_ro ON population_tx;
CREATE TRIGGER trg_poptx_ro
  BEFORE UPDATE OR DELETE ON population_tx
  FOR EACH ROW EXECUTE FUNCTION fn_poptx_append_only();
