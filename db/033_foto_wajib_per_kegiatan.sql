-- =====================================================================
-- 033 — FOTO WAJIB DIPECAH PER KEGIATAN
-- Permintaan Abdur, 18 Desember 2026.
--
-- Sampai sekarang foto wajib adalah satu saklar untuk semua kegiatan.
-- Masalahnya ada di pencatatan pakan: pakan bebek Abdur basah (karak dan
-- nasi dicampur air saat diberikan), jadi tangan anak kandang kotor dan
-- tidak bisa memegang HP. Mereka mencatat di kertas lalu memindahkannya ke
-- aplikasi sore hari — yang berarti fotonya diambil berjam-jam setelah
-- kejadian, bukan saat memberi pakan.
--
-- Dan foto pakan memang bukti yang lemah: foto seember pakan tidak
-- menunjukkan beratnya. 40 kg dan 60 kg fotonya sama saja. Yang dijaga
-- sebenarnya tidak terjaga, sementara bebannya paling berat di seluruh
-- aplikasi — dua kali sehari, tiap hari, tiap kandang.
--
-- Foto kematian kebalikannya: dia membuktikan bebeknya benar-benar mati.
-- Tanpa itu siapa pun bisa mencatat "mati 5 ekor" lalu menjual 5 ekor
-- hidup. Kejadiannya jarang, dan saat mengangkat bangkai tangan tidak
-- berlepotan pakan. Foto timbang juga kuat — yang difoto layar timbangan,
-- angkanya terbaca langsung — dan cuma tiap 3 hari.
--
-- Jadi saklarnya dipecah. Nota pembelian, biaya, opname, dan panen tetap
-- ikut foto_wajib yang lama; tidak ada yang berubah di sana.
-- =====================================================================

INSERT INTO master_config(key, value, description)
SELECT 'foto_wajib_pakan', 'false'::jsonb,
       'Foto bukti wajib saat mencatat pemberian pakan. Dimatikan 18 Des 2026 atas keputusan OWNER: pakan basah membuat tangan anak kandang kotor, dan foto ember tidak membuktikan beratnya. Penggantinya FCR per kandang, stock opname, dan kartu penyesuaian jatah.'
WHERE NOT EXISTS (SELECT 1 FROM master_config WHERE key='foto_wajib_pakan');

-- Kematian dan timbang mewarisi nilai yang berlaku sekarang, supaya migrasi
-- ini tidak diam-diam melonggarkan penjagaan yang sudah dipilih pemilik.
INSERT INTO master_config(key, value, description)
SELECT 'foto_wajib_kematian', COALESCE((SELECT value FROM master_config WHERE key='foto_wajib'), 'true'::jsonb),
       'Foto bukti wajib saat mencatat kematian. Membuktikan bebeknya benar-benar mati — tanpa ini, bebek hidup bisa dicatat sebagai mati lalu dijual.'
WHERE NOT EXISTS (SELECT 1 FROM master_config WHERE key='foto_wajib_kematian');

INSERT INTO master_config(key, value, description)
SELECT 'foto_wajib_timbang', COALESCE((SELECT value FROM master_config WHERE key='foto_wajib'), 'true'::jsonb),
       'Foto bukti wajib saat input timbang. Yang difoto layar timbangan, jadi angkanya terbaca langsung — bukti terkuat di sistem ini.'
WHERE NOT EXISTS (SELECT 1 FROM master_config WHERE key='foto_wajib_timbang');
