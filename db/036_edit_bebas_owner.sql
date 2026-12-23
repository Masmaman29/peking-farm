-- =====================================================================
-- 036 — MODE EDIT BEBAS UNTUK AKUN OWNER
-- Permintaan Abdur, 23 Desember 2026, setelah diberi dua pilihan dan
-- memilih yang ini dengan sadar.
--
-- Semua penjaga kunci di database — append-only, no-hard-delete, kunci
-- siklus, batas mundur, snapshot HPP, rantai audit — dilewati begitu
-- penanda pf.bebas bernilai 'on'. Penanda itu hanya dinyalakan oleh
-- aksi EDIT_BEBAS dan HAPUS_BEBAS, yang hanya boleh dijalankan akun
-- OWNER dan hanya kalau sakelar Mode Edit Bebas di Pengaturan menyala.
-- Penanda bersifat lokal transaksi, jadi mati sendiri begitu
-- transaksinya selesai.
--
-- Perubahan lewat mode ini TIDAK menulis baris audit dan TIDAK
-- menyimpan nilai lama. Itu memang yang diminta.
--
-- Tiga fungsi sengaja TIDAK dilewati, karena bukan pembatasan
-- melainkan mesin yang membuat aplikasi tetap jalan:
--   * fn_set_updated_at   — hanya mengisi kolom updated_at;
--   * fn_audit_hash       — menyusun rantai hash saat baris audit baru
--                           dibuat; kalau dilewati, baris audit
--                           berikutnya gagal disimpan;
--   * fn_mortality_to_ledger — menjaga ledger populasi sejalan dengan
--                           tabel kematian; kalau dilewati, populasi
--                           dan catatan kematian jadi berbeda angka.
-- Catatan: menghapus baris audit_log membuat rantai hash-nya putus,
-- dan halaman pemeriksaan rantai akan melaporkannya rusak. Itu akibat
-- mekanis, bukan penolakan.
-- =====================================================================

CREATE OR REPLACE FUNCTION public.fn_append_only()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  RAISE EXCEPTION 'Tabel % bersifat append-only (%). Gunakan transaksi koreksi.', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'integrity_constraint_violation';
END $function$;

CREATE OR REPLACE FUNCTION public.fn_approval_final()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  IF OLD.status <> 'PENDING' THEN
    RAISE EXCEPTION 'Approval % sudah diputuskan (%)', OLD.id, OLD.status USING ERRCODE='integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.fn_backdate_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_batas  integer := fn_batas_backdate();
  v_mundur integer;
  v_role   text;
  v_apa    text;
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  IF NEW.type NOT IN ('PURCHASE', 'USAGE') THEN RETURN NEW; END IF;
  v_apa := CASE NEW.type WHEN 'PURCHASE' THEN 'Nota pembelian' ELSE 'Catatan pakan' END;

  /* Pembatalan SELALU boleh. Membatalkan adalah cara yang benar untuk
     meralat, dan memblokirnya akan mengunci baris lama selamanya. Baris yang
     memang sudah dibatalkan juga dilewati. */
  IF TG_OP = 'UPDATE' THEN
    IF NEW.deleted_at IS NOT NULL THEN RETURN NEW; END IF;
    /* Perubahan yang tidak menyentuh nilai, tanggal, atau status —
       misalnya menempel foto — tidak perlu diperiksa ulang. */
    IF NEW.status      IS NOT DISTINCT FROM OLD.status
       AND NEW.occurred_at  IS NOT DISTINCT FROM OLD.occurred_at
       AND NEW.qty_kg       IS NOT DISTINCT FROM OLD.qty_kg
       AND NEW.price_per_kg IS NOT DISTINCT FROM OLD.price_per_kg
    THEN RETURN NEW; END IF;
  END IF;

  v_mundur := fn_hari_mundur(NEW.occurred_at);   -- hari kalender Indonesia, satu rumus
  IF v_mundur <= v_batas THEN RETURN NEW; END IF;

  IF NEW.backdate_reason IS NULL OR length(btrim(NEW.backdate_reason)) < 5 THEN
    RAISE EXCEPTION '% bertanggal % (mundur % hari, batas % hari) harus menyertakan alasan koreksi.',
      v_apa, NEW.occurred_at::date, v_mundur, v_batas USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'INSERT' AND NEW.status = 'APPROVED' THEN
    RAISE EXCEPTION '% mundur % hari (batas % hari) tidak boleh langsung disetujui. Masukkan sebagai PENDING lalu minta persetujuan OWNER.',
      v_apa, v_mundur, v_batas USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'APPROVED' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'APPROVED') THEN
    SELECT role::text INTO v_role FROM app_user WHERE id = COALESCE(NEW.updated_by, NEW.created_by);
    IF v_role IS DISTINCT FROM 'OWNER' THEN
      RAISE EXCEPTION '% mundur % hari hanya boleh disetujui OWNER. Peran % tidak berhak.',
        v_apa, v_mundur, COALESCE(v_role,'(tidak dikenal)') USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.fn_chain_head_nodel()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  RAISE EXCEPTION 'audit_chain_head tidak boleh dihapus: barisnya adalah ujung rantai jejak audit.'
    USING ERRCODE = 'integrity_constraint_violation';
END $function$;

CREATE OR REPLACE FUNCTION public.fn_correction_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE v_role text;
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Koreksi HPP tidak bisa dihapus.' USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.status <> 'PENDING' THEN
    RAISE EXCEPTION 'Koreksi yang sudah % tidak bisa diubah lagi.', OLD.status USING ERRCODE = '23514';
  END IF;

  IF NEW.status IN ('APPROVED','REJECTED') THEN
    IF NEW.approved_by IS NULL THEN
      RAISE EXCEPTION 'Koreksi HPP harus menyebutkan siapa yang memutuskan.' USING ERRCODE = '23514';
    END IF;
    SELECT role::text INTO v_role FROM app_user WHERE id = NEW.approved_by;
    IF v_role IS DISTINCT FROM 'OWNER' THEN
      RAISE EXCEPTION 'Hanya OWNER yang boleh memutuskan koreksi keuangan. Peran % tidak berhak.', COALESCE(v_role,'(tidak dikenal)')
        USING ERRCODE = '42501';
    END IF;
    IF NEW.approved_at IS NULL THEN NEW.approved_at := now(); END IF;
  END IF;
  RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.fn_cycle_closed_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  IF OLD.status = 'CLOSED' AND NEW.status <> 'CLOSED' THEN
    RAISE EXCEPTION 'Siklus % sudah ditutup dan tidak bisa dibuka kembali.', OLD.code
      USING ERRCODE='integrity_constraint_violation';
  END IF;
  IF OLD.status = 'CLOSED' AND NEW.closed_at <> OLD.closed_at THEN
    RAISE EXCEPTION 'Tanggal penutupan siklus % tidak bisa diubah.', OLD.code
      USING ERRCODE='integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.fn_cycle_lock_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE izin text;
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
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
END $function$;

CREATE OR REPLACE FUNCTION public.fn_expense_kategori_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  IF NEW.category::text NOT IN ('DOD', 'PAKAN') THEN RETURN NEW; END IF;
  IF NEW.deleted_at IS NOT NULL THEN RETURN NEW; END IF;          -- pembatalan selalu boleh
  IF TG_OP = 'UPDATE' AND OLD.status = 'APPROVED' THEN RETURN NEW; END IF;  -- baris lama tidak diusik
  IF NEW.status <> 'APPROVED' THEN RETURN NEW; END IF;            -- draf/pending tidak masuk biaya

  RAISE EXCEPTION 'Biaya berkategori % tidak boleh disetujui: biaya DOD sudah dihitung dari data bibit siklus, dan biaya pakan dari pemakaian pakan. Mencatatnya lagi menghitung dua kali.',
    NEW.category USING ERRCODE = '23514';
END $function$;

CREATE OR REPLACE FUNCTION public.fn_invtx_lengkapi_harga()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE lama jsonb; baru jsonb;
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Catatan stok tidak bisa dihapus. Gunakan transaksi koreksi.'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  IF OLD.price_per_unit IS NOT NULL THEN
    RAISE EXCEPTION 'Harga pada nota ini sudah terisi (% per satuan) dan tidak bisa diubah. Catat nota koreksi kalau harganya keliru.', OLD.price_per_unit
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  IF NEW.price_per_unit IS NULL OR NEW.price_per_unit <= 0 THEN
    RAISE EXCEPTION 'Harga yang dilengkapi harus lebih dari 0.'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  -- Seluruh kolom selain harga harus sama persis. Dibandingkan sebagai jsonb
  -- supaya kolom yang ditambahkan di kemudian hari ikut terjaga dengan
  -- sendirinya, tanpa perlu mengingat memperbarui daftar di sini.
  lama := to_jsonb(OLD) - 'price_per_unit';
  baru := to_jsonb(NEW) - 'price_per_unit';
  IF lama IS DISTINCT FROM baru THEN
    RAISE EXCEPTION 'Pada catatan stok lama hanya harga yang boleh dilengkapi; jumlah, tanggal, dan isian lain tidak bisa diubah.'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.fn_lock_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  IF OLD.locked AND NEW.locked AND
     to_jsonb(NEW) - 'status' - 'updated_at' - 'updated_by' - 'deleted_at' - 'deleted_by' - 'delete_reason' - 'locked_at'
     <> to_jsonb(OLD) - 'status' - 'updated_at' - 'updated_by' - 'deleted_at' - 'deleted_by' - 'delete_reason' - 'locked_at'
  THEN
    RAISE EXCEPTION 'Record % terkunci. Ajukan koreksi (correction_request).', OLD.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.fn_no_hard_delete()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  RAISE EXCEPTION 'Hapus fisik tidak diizinkan pada %. Gunakan soft delete dengan approval.', TG_TABLE_NAME
    USING ERRCODE = 'integrity_constraint_violation';
END $function$;

CREATE OR REPLACE FUNCTION public.fn_order_approval_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE v_role text;
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  -- hanya saat order KELUAR dari status menunggu persetujuan
  IF OLD.status IS DISTINCT FROM 'PENDING_APPROVAL' THEN RETURN NEW; END IF;
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
  -- membatalkan order selalu boleh
  IF NEW.status = 'CANCELLED' THEN RETURN NEW; END IF;

  SELECT role::text INTO v_role FROM app_user WHERE id = NEW.decided_by;
  IF v_role IS NULL OR v_role NOT IN ('OWNER', 'ADMIN') THEN
    RAISE EXCEPTION 'Order yang menunggu persetujuan hanya boleh diputuskan Owner atau Admin. Peran % tidak berhak.',
      COALESCE(v_role, '(tidak disebutkan)') USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.fn_order_status_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE ok boolean := false;
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  IF OLD.status = NEW.status THEN RETURN NEW; END IF;
  ok := CASE OLD.status
    WHEN 'NEW'              THEN NEW.status IN ('CONFIRMED','PENDING_APPROVAL','CANCELLED')
    WHEN 'PENDING_APPROVAL' THEN NEW.status IN ('CONFIRMED','CANCELLED')
    WHEN 'CONFIRMED'        THEN NEW.status IN ('PAID','PREPARING','CANCELLED')
    WHEN 'PAID'             THEN NEW.status IN ('PREPARING','READY','DELIVERED','CANCELLED')
    WHEN 'PREPARING'        THEN NEW.status IN ('READY','DELIVERED','CANCELLED')
    WHEN 'READY'            THEN NEW.status IN ('DELIVERED','CANCELLED')
    ELSE false END;
  IF NOT ok THEN
    RAISE EXCEPTION 'Transisi status order % → % tidak diizinkan', OLD.status, NEW.status USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.fn_overhead_periode_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  IF NEW.deleted_at IS NOT NULL THEN RETURN NEW; END IF;          -- pembatalan selalu boleh
  IF NEW.cycle_id IS NOT NULL THEN                                 -- biaya milik satu batch
    IF NEW.periode_dari IS NOT NULL OR NEW.periode_sampai IS NOT NULL THEN
      RAISE EXCEPTION 'Periode hanya untuk biaya tingkat farm. Biaya yang menempel pada batch memakai tanggal kejadian, bukan periode.'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- di sini: biaya tingkat farm
  IF NEW.status <> 'APPROVED' THEN RETURN NEW; END IF;             -- draf belum dibagi
  IF NEW.periode_dari IS NULL OR NEW.periode_sampai IS NULL THEN
    RAISE EXCEPTION 'Biaya tingkat farm wajib menyebutkan periode (dari tanggal sampai tanggal), supaya sistem tahu hari-hari mana yang dibebani.'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.periode_sampai < NEW.periode_dari THEN
    RAISE EXCEPTION 'Periode biaya terbalik: tanggal akhir (%) lebih awal dari tanggal mulai (%).',
      NEW.periode_sampai, NEW.periode_dari USING ERRCODE = '23514';
  END IF;
  IF (NEW.periode_sampai - NEW.periode_dari) > 400 THEN
    RAISE EXCEPTION 'Periode biaya lebih dari 400 hari. Periksa tanggalnya — biaya tingkat farm biasanya per bulan.'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.fn_poptx_append_only()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE iz_tgl text; iz_qty text; lama jsonb; baru jsonb;
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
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
END $function$;

CREATE OR REPLACE FUNCTION public.fn_poptx_closed_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE st cycle_status; cd text;
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  SELECT status, code INTO st, cd FROM cycle WHERE id = NEW.cycle_id;
  IF st = 'CLOSED' THEN
    RAISE EXCEPTION 'Siklus % sudah ditutup. Catatan baru tidak bisa ditambahkan.', cd
      USING ERRCODE='integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.fn_snapshot_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  RAISE EXCEPTION 'Potret HPP tidak bisa diubah atau dihapus. Pakai koreksi (cycle_hpp_correction) yang menunjuk ke potret ini.'
    USING ERRCODE = '23514';
END $function$;

CREATE OR REPLACE FUNCTION public.trg_ws_nodel()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  RAISE EXCEPTION 'Sampel berat tidak boleh dihapus. Ajukan koreksi pada timbangannya.';
END $function$;

CREATE OR REPLACE FUNCTION public.trg_ws_noupd()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  /* Mode Edit Bebas (OWNER). Lihat migrasi 036. */
  IF current_setting('pf.bebas', true) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  RAISE EXCEPTION 'Sampel berat tidak boleh diubah. Ajukan koreksi pada timbangannya.';
END $function$;

-- --- Sakelar di Pengaturan. Mati secara bawaan. ---
INSERT INTO master_config(key, value)
VALUES ('mode_edit_bebas', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;
