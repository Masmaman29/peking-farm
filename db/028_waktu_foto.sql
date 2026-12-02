-- 028 — WAKTU PENGAMBILAN FOTO, supaya foto dari galeri boleh dipakai.
-- Diminta Abdur 2 Des 2026.
--
-- MASALAHNYA. Anak kandang bekerja dengan tangan kotor, jadi HP tidak dibawa
-- keliling kandang. Catatan ditulis di kertas saat kejadian, lalu dipindahkan
-- ke aplikasi sore hari. Aturan lama mewajibkan foto dari KAMERA SAAT ITU
-- JUGA — padahal bangkai yang ditemukan jam 9 pagi sudah dibuang waktu
-- catatannya dimasukkan jam 5 sore. Aturan itu memaksa foto yang tidak
-- membuktikan apa pun, atau memaksa bangkai ditahan sampai sore.
--
-- YANG MENGGANTIKAN. Foto boleh dari galeri, tapi WAKTU PENGAMBILANNYA
-- diperiksa dari dalam berkasnya sendiri (EXIF):
--   diambil hari ini      -> diterima
--   diambil kemarin/lama  -> DITOLAK, tanggalnya disebutkan
--   tidak ada catatan waktu -> diterima, TAPI ditandai dan Manager diberi
--                              tahu. Foto lewat WhatsApp atau tangkapan layar
--                              memang catatan waktunya hilang, jadi tidak
--                              dilarang — hanya tidak disamakan.
--
-- Penjaga lama tetap berlaku: foto yang pernah dipakai tetap ditolak, jadi
-- satu foto tidak bisa dipakai dua kali, dari galeri maupun kamera.

-- Kolom taken_at SUDAH ADA di schema sejak awal (001) tapi tidak pernah diisi
-- oleh kode mana pun. Migrasi ini tidak menambah kolom; yang berubah adalah
-- sekarang kolom itu benar-benar diisi, dan dipakai sebagai penjaga.
ALTER TABLE attachment ADD COLUMN IF NOT EXISTS taken_at timestamptz;

COMMENT ON COLUMN attachment.taken_at IS
  'Waktu foto diambil menurut EXIF berkasnya. NULL = berkas tidak menyimpan waktu (mis. lewat WhatsApp atau tangkapan layar) — bukan berarti palsu, tapi tidak bisa dipastikan.';

-- Baris lama tidak diisi mundur: waktunya memang tidak pernah direkam, dan
-- menebaknya dari created_at akan mengaku tahu sesuatu yang tidak diketahui.

CREATE INDEX IF NOT EXISTS ix_attachment_tanpa_waktu
  ON attachment (entity_type, uploaded_at) WHERE taken_at IS NULL;

-- Bukti yang waktunya tidak bisa dipastikan — untuk diperiksa Abdur/Hisyam.
CREATE OR REPLACE VIEW v_bukti_tanpa_waktu AS
SELECT a.id, a.entity_type, a.entity_id, a.kind, a.file_url, a.source,
       a.uploaded_at, u.name AS diunggah_oleh
  FROM attachment a LEFT JOIN app_user u ON u.id = a.uploaded_by
 WHERE a.taken_at IS NULL AND a.source IS DISTINCT FROM 'kamera'
 ORDER BY a.uploaded_at DESC;

COMMENT ON VIEW v_bukti_tanpa_waktu IS
  'Foto dari galeri yang berkasnya tidak menyimpan waktu pengambilan. Bukan tuduhan — daftar untuk diperiksa.';
