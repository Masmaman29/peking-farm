-- =====================================================================
-- 034 — PENCATATAN PAKAN BOLEH MUNDUR, DENGAN ATURAN YANG SUDAH ADA
-- Permintaan Abdur, 18 Desember 2026.
--
-- Lembar pakan per kandang menampilkan H1 sampai panen, jadi hari yang
-- terlewat jadi kelihatan — dan begitu kelihatan, harus bisa diisi. Sampai
-- sekarang pencatatan pakan selalu bertanggal now(), tidak ada jalan
-- mengisi hari kemarin.
--
-- Aturannya tidak dikarang baru: sistem ini sudah punya batas mundur untuk
-- nota pembelian sejak migrasi 019 — fn_batas_backdate(), bawaan 7 hari,
-- lewat batas wajib beralasan dan hanya OWNER yang boleh menyetujui.
-- Penjaganya fn_backdate_guard, tapi dia langsung keluar untuk baris yang
-- bukan PURCHASE. Di sini jangkauannya diperluas ke USAGE, supaya satu
-- aturan berlaku untuk dua-duanya dan tetap dijaga di database — bukan
-- cuma di layar, yang bisa dilewati siapa pun yang tahu caranya.
--
-- Yang TIDAK dilonggarkan: mengubah angka yang sudah tercatat. Itu tetap
-- lewat pengajuan koreksi. Mengisi hari kosong memperbaiki kelalaian;
-- mengubah angka yang sudah ada bisa menutupi sesuatu. Dua hal berbeda.
-- =====================================================================

CREATE OR REPLACE FUNCTION fn_backdate_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_batas  integer := fn_batas_backdate();
  v_mundur integer;
  v_role   text;
  v_apa    text;
BEGIN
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
END $$;
