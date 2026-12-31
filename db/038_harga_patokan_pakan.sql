/* Harga patokan pakan per batch — keputusan Abdur 31 Des 2026.
   Dipakai HANYA untuk tabel "Biaya pakan per batch" (kilo x patokan). HPP,
   modal, dan laba tetap memakai harga dari nota; angka ini tidak menyentuhnya.
   Disimpan per batch, bukan di Pengaturan, karena harga bahan berubah tiap batch.
   NULL = belum diisi. Sengaja tidak diberi angka bawaan. */
ALTER TABLE cycle ADD COLUMN IF NOT EXISTS harga_patokan_pakan numeric(12,2)
  CHECK (harga_patokan_pakan IS NULL OR harga_patokan_pakan > 0);
