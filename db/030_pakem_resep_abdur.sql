-- =====================================================================
-- 030 — PAKEM RESEP CAMPURAN AR-FARM
-- Permintaan Abdur, 10 Desember 2026: "better kamu aja yang pakemkan,
-- per 200 kg butuh campuran apa aja, mereka tinggal timbang."
--
-- Migrasi 029 memberi tempatnya, tapi isinya masih harus diketik sendiri.
-- Berkas ini yang mengisinya, sehingga begitu aplikasi naik, bahan baku
-- dan resepnya sudah berdiri dan tombol Campur Pakan langsung bisa
-- dipakai.
--
-- Angkanya dari Abdur sendiri (9-10 Des 2026):
--   sentrat 2 : nasi aking 3 : jagung giling 1 : bekatul 2
--   nasi aking TIDAK diaduk ke campuran kering — dicampur saat pakan
--   diberikan, karena dibasahi sedikit air.
--
-- Aman dijalankan ulang, dan tidak menimpa apa pun:
--   * bahan hanya dibuat kalau belum ada yang namanya mirip (tidak
--     peduli huruf besar-kecil), supaya BEKATUL milik Abdur tidak
--     berduplikat dengan "Bekatul" buatan berkas ini;
--   * resep hanya dibuat kalau farm belum punya resep aktif. Kalau
--     Abdur sudah menyusun resepnya sendiri, punyanya yang menang.
-- =====================================================================

DO $$
DECLARE
  f_id   uuid;
  u_id   uuid;
  r_id   uuid;
  id_sen uuid; id_ak uuid; id_jag uuid; id_bek uuid;
BEGIN
  SELECT id INTO f_id FROM farm ORDER BY created_at LIMIT 1;
  IF f_id IS NULL THEN RETURN; END IF;            -- farm belum disetup
  SELECT id INTO u_id FROM app_user
    WHERE farm_id = f_id AND role = 'OWNER' AND is_active ORDER BY created_at LIMIT 1;
  IF u_id IS NULL THEN RETURN; END IF;            -- belum ada Owner

  -- ---- SENTRAT / KONSENTRAT ----
  SELECT id INTO id_sen FROM inventory
   WHERE farm_id = f_id AND is_active AND name ~* '(sentrat|konsentrat|kgp)' LIMIT 1;
  IF id_sen IS NULL THEN
    INSERT INTO inventory(farm_id,name,category,unit,min_qty)
      VALUES (f_id,'Konsentrat KGP 709','Bahan baku pakan','kg',100) RETURNING id INTO id_sen;
  END IF;

  -- ---- NASI AKING ----
  SELECT id INTO id_ak FROM inventory
   WHERE farm_id = f_id AND is_active AND name ~* 'aking' LIMIT 1;
  IF id_ak IS NULL THEN
    INSERT INTO inventory(farm_id,name,category,unit,min_qty)
      VALUES (f_id,'Nasi aking','Bahan baku pakan','kg',150) RETURNING id INTO id_ak;
  END IF;

  -- ---- JAGUNG GILING ----
  SELECT id INTO id_jag FROM inventory
   WHERE farm_id = f_id AND is_active AND name ~* 'jagung' LIMIT 1;
  IF id_jag IS NULL THEN
    INSERT INTO inventory(farm_id,name,category,unit,min_qty)
      VALUES (f_id,'Jagung giling','Bahan baku pakan','kg',50) RETURNING id INTO id_jag;
  END IF;

  -- ---- BEKATUL ----
  SELECT id INTO id_bek FROM inventory
   WHERE farm_id = f_id AND is_active AND name ~* '(bekatul|katul|dedak)' LIMIT 1;
  IF id_bek IS NULL THEN
    INSERT INTO inventory(farm_id,name,category,unit,min_qty)
      VALUES (f_id,'Bekatul','Bahan baku pakan','kg',100) RETURNING id INTO id_bek;
  END IF;

  -- ---- RESEP ----
  -- Hanya kalau farm belum punya resep aktif. Resep buatan Abdur sendiri
  -- tidak boleh ditimpa oleh angka dari berkas ini.
  IF EXISTS (SELECT 1 FROM feed_recipe WHERE farm_id = f_id AND is_active) THEN
    RETURN;
  END IF;

  INSERT INTO feed_recipe(farm_id,name,created_by)
    VALUES (f_id,'Campuran Grower AR-FARM',u_id) RETURNING id INTO r_id;

  INSERT INTO feed_recipe_item(recipe_id,inventory_id,bagian,dicampur_awal) VALUES
    (r_id, id_sen, 2, true),    -- 200 kg kering -> 80 kg
    (r_id, id_jag, 1, true),    --               -> 40 kg
    (r_id, id_bek, 2, true),    --               -> 80 kg
    (r_id, id_ak,  3, false);   -- saat pemberian: 5 kg kering : 3 kg aking

  INSERT INTO audit_log(actor_id,action,entity_type,entity_id,detail)
    VALUES (u_id,'CREATE','feed_recipe',r_id::text,
      'Resep campuran "Campuran Grower AR-FARM" dipasang dari pakem: sentrat 2 · nasi aking 3 · jagung giling 1 · bekatul 2; nasi aking dicampur saat pemberian');
END $$;
