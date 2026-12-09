-- =====================================================================
-- 029 — MENCAMPUR PAKAN SENDIRI
-- Permintaan Abdur, 10 Desember 2026.
--
-- Sejak Abdur mencampur pakan sendiri, ada tiga hal yang tidak punya
-- tempat di skema lama:
--   1. harga bahan baku. inventory_tx hanya mencatat jumlah, sehingga
--      biaya bahan tidak bisa mengalir ke HPP. Harga bahan berubah-ubah
--      (bekatul Abdur turun Rp 900/kg dalam hitungan hari), jadi harganya
--      harus ikut di setiap nota, bukan satu angka di pengaturan.
--   2. resep campuran. Perbandingan bahan perlu tersimpan supaya anak
--      kandang cukup mengisi satu angka saat mencampur.
--   3. stok bahan tidak pernah bisa turun — tidak ada jalur barang keluar
--      sama sekali.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. HARGA DI NOTA BARANG MASUK
-- ---------------------------------------------------------------------
-- Boleh NULL: baris lama tidak punya harga dan tidak boleh dikarang.
-- Bahan tanpa harga nanti ditolak saat dipakai mencampur, bukan dihitung
-- sebagai nol — nol akan membuat HPP terlihat murah padahal uangnya keluar.
ALTER TABLE inventory_tx ADD COLUMN IF NOT EXISTS price_per_unit numeric(14,2);
-- ADD CONSTRAINT tidak punya IF NOT EXISTS, jadi dijaga sendiri: kalau
-- migrasi ini pernah berhenti separuh jalan, jalan ulangnya tidak gagal.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'inv_tx_price_positif') THEN
    ALTER TABLE inventory_tx ADD CONSTRAINT inv_tx_price_positif
      CHECK (price_per_unit IS NULL OR price_per_unit > 0);
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- 2. HARGA RATA-RATA TERTIMBANG TIAP BAHAN
-- ---------------------------------------------------------------------
-- Dihitung dari nota pembelian yang ada harganya. Rata-rata tertimbang,
-- bukan harga nota terakhir: kalau bekatul dibeli 100 kg @3.500 lalu
-- 100 kg @2.600, yang dipakai 3.050 — itu uang yang benar-benar keluar.
CREATE OR REPLACE VIEW v_harga_bahan AS
SELECT i.id AS inventory_id, i.name, i.unit,
       SUM(t.qty)                                AS kg_dibeli,
       SUM(t.qty * t.price_per_unit)             AS total_rp,
       ROUND(SUM(t.qty * t.price_per_unit) / NULLIF(SUM(t.qty),0), 2) AS harga_rata
  FROM inventory i
  JOIN inventory_tx t ON t.inventory_id = i.id
 WHERE t.type = 'IN' AND t.price_per_unit IS NOT NULL
 GROUP BY i.id, i.name, i.unit;

-- ---------------------------------------------------------------------
-- 3. RESEP CAMPURAN
-- ---------------------------------------------------------------------
-- Disimpan sebagai PERBANDINGAN (bagian), bukan kilogram tetap, supaya
-- satu resep bisa dipakai untuk campuran 50 kg maupun 500 kg.
--
-- dicampur_awal memisahkan dua hal yang di kandang Abdur memang terpisah:
-- sentrat, jagung, dan bekatul diaduk jadi campuran kering yang disimpan
-- di karung; nasi aking baru dicampur saat pakan mau diberikan, karena
-- dibasahi sedikit air. Kalau keduanya disatukan, stok di aplikasi tidak
-- akan pernah cocok dengan tumpukan di gudang.
CREATE TABLE IF NOT EXISTS feed_recipe (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  farm_id     uuid NOT NULL REFERENCES farm(id),
  name        text NOT NULL,
  is_active   boolean NOT NULL DEFAULT true,
  created_by  uuid NOT NULL REFERENCES app_user(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS feed_recipe_item (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipe_id     uuid NOT NULL REFERENCES feed_recipe(id) ON DELETE CASCADE,
  inventory_id  uuid NOT NULL REFERENCES inventory(id),
  bagian        numeric(10,3) NOT NULL CHECK (bagian > 0),
  dicampur_awal boolean NOT NULL DEFAULT true,   -- false = dicampur saat pemberian
  UNIQUE (recipe_id, inventory_id)
);

-- Hanya satu resep aktif per farm. Dua resep aktif membuat tombol Campur
-- tidak tahu mana yang dipakai, dan itu jenis kebingungan yang berakhir di
-- pakan salah takaran.
CREATE UNIQUE INDEX IF NOT EXISTS feed_recipe_satu_aktif
  ON feed_recipe (farm_id) WHERE is_active;

-- Ringkasan resep: bagian tiap bahan, porsinya, dan harga bahannya.
CREATE OR REPLACE VIEW v_resep_aktif AS
SELECT r.id AS recipe_id, r.farm_id, r.name AS resep,
       ri.inventory_id, i.name AS bahan, i.unit,
       ri.bagian, ri.dicampur_awal,
       SUM(ri.bagian)      OVER (PARTITION BY r.id) AS total_bagian,
       SUM(ri.bagian) FILTER (WHERE ri.dicampur_awal)
                           OVER (PARTITION BY r.id) AS bagian_kering,
       h.harga_rata,
       COALESCE(s.qty,0)   AS stok
  FROM feed_recipe r
  JOIN feed_recipe_item ri ON ri.recipe_id = r.id
  JOIN inventory i         ON i.id = ri.inventory_id
  LEFT JOIN v_harga_bahan h ON h.inventory_id = ri.inventory_id
  LEFT JOIN v_inventory_stock s ON s.inventory_id = ri.inventory_id
 WHERE r.is_active;

-- ---------------------------------------------------------------------
-- 4. CATATAN PENCAMPURAN
-- ---------------------------------------------------------------------
-- Satu baris per sesi mencampur. Harga per kg DIBEKUKAN di sini: harga
-- bahan berubah, dan HPP batch lama tidak boleh ikut berubah setiap kali
-- Abdur membeli bekatul dengan harga baru.
CREATE TABLE IF NOT EXISTS feed_mix (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  farm_id      uuid NOT NULL REFERENCES farm(id),
  recipe_id    uuid NOT NULL REFERENCES feed_recipe(id),
  qty_kg       numeric(14,3) NOT NULL CHECK (qty_kg > 0),
  total_rp     numeric(14,2) NOT NULL CHECK (total_rp > 0),
  harga_per_kg numeric(14,2) NOT NULL CHECK (harga_per_kg > 0),
  feed_tx_id   uuid REFERENCES feed_transaction(id),
  note         text,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  created_by   uuid NOT NULL REFERENCES app_user(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS feed_mix_waktu ON feed_mix (occurred_at DESC);

-- Bahan apa saja yang terpakai di satu pencampuran, berikut harganya saat
-- itu. Tanpa ini, pencampuran lama tidak bisa ditelusuri setelah harga
-- bahan berubah.
CREATE TABLE IF NOT EXISTS feed_mix_item (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mix_id       uuid NOT NULL REFERENCES feed_mix(id) ON DELETE CASCADE,
  inventory_id uuid NOT NULL REFERENCES inventory(id),
  qty          numeric(14,3) NOT NULL CHECK (qty > 0),
  harga_satuan numeric(14,2) NOT NULL CHECK (harga_satuan > 0)
);

-- Pencampuran bersifat append-only, sama seperti catatan uang yang lain.
-- Salah campur diperbaiki dengan pencampuran koreksi, bukan dengan
-- menghapus jejaknya.
DROP TRIGGER IF EXISTS mix_ro ON feed_mix;
CREATE TRIGGER mix_ro BEFORE UPDATE OR DELETE ON feed_mix
  FOR EACH ROW EXECUTE FUNCTION fn_append_only();
DROP TRIGGER IF EXISTS mix_item_ro ON feed_mix_item;
CREATE TRIGGER mix_item_ro BEFORE UPDATE OR DELETE ON feed_mix_item
  FOR EACH ROW EXECUTE FUNCTION fn_append_only();
