-- =====================================================================
-- 031 — MELENGKAPI HARGA PADA NOTA STOK YANG SUDAH TERCATAT
-- Permintaan Abdur, 10 Desember 2026.
--
-- Kolom harga di nota barang masuk baru ada sejak migrasi 029. Nota yang
-- dicatat sebelum itu — misalnya 770 kg jagung milik Abdur — punya jumlah
-- tapi tidak punya harga, bukan karena pencatatnya lalai melainkan karena
-- waktu itu memang tidak ditanyakan. Akibatnya bahan itu tidak bisa
-- dipakai mencampur dan nilainya tidak muncul di Gudang.
--
-- Jalan keluar yang SALAH: menghapus lalu mencatat ulang. Stoknya akan
-- berlipat dan riwayatnya rusak.
--
-- Jalan keluar di sini: inventory_tx tetap append-only, dengan satu
-- pengecualian yang sempit dan bisa diperiksa —
--   * harga hanya boleh diisi kalau sebelumnya KOSONG;
--   * harga yang sudah terisi tidak bisa diubah, selamanya;
--   * tidak ada kolom lain yang boleh ikut berubah dalam UPDATE itu;
--   * penghapusan tetap dilarang sepenuhnya.
-- Dengan begitu melengkapi data yang dulu tidak diminta tetap mungkin,
-- tanpa membuka pintu untuk mengutak-atik angka yang sudah jadi.
-- =====================================================================

CREATE OR REPLACE FUNCTION fn_invtx_lengkapi_harga() RETURNS trigger AS $$
DECLARE lama jsonb; baru jsonb;
BEGIN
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
END $$ LANGUAGE plpgsql;

-- Nama triggernya sengaja dipertahankan: perkakas uji dan catatan operasional
-- sudah menyebut nama ini.
DROP TRIGGER IF EXISTS trg_invtx_ro ON inventory_tx;
CREATE TRIGGER trg_invtx_ro
  BEFORE UPDATE OR DELETE ON inventory_tx
  FOR EACH ROW EXECUTE FUNCTION fn_invtx_lengkapi_harga();

-- Bahan yang stoknya ada tapi notanya belum berharga. Dipakai layar untuk
-- menunjukkan apa yang kurang, bukan diam-diam menyembunyikan kartunya.
CREATE OR REPLACE VIEW v_bahan_tanpa_harga AS
SELECT i.id AS inventory_id, i.name, i.unit, i.category,
       COALESCE(s.qty,0)                                   AS stok,
       COUNT(*) FILTER (WHERE t.price_per_unit IS NULL)::int AS nota_kosong
  FROM inventory i
  JOIN inventory_tx t ON t.inventory_id = i.id AND t.type = 'IN'
  LEFT JOIN v_inventory_stock s ON s.inventory_id = i.id
 WHERE i.is_active
 GROUP BY i.id, i.name, i.unit, i.category, s.qty
HAVING COUNT(*) FILTER (WHERE t.price_per_unit IS NULL) > 0;
