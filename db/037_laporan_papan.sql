-- =====================================================================
-- 037 — LAPORAN PAPAN KANDANG LEWAT TELEGRAM
-- Permintaan Abdur, 31 Desember 2026.
--
-- Anak kandang menulis laporan harian di papan tulis yang digantung di
-- kandang. Fotonya dikirim ke grup Telegram, dibaca Claude, lalu dicatat ke
-- aplikasi SETELAH OWNER menekan YA pada rekapnya.
--
-- Tabel ini menyimpan isi papan apa adanya, termasuk yang belum punya kolom
-- di tabel lain (sisa pakan), dan menjadi penjaga supaya satu rekap tidak
-- pernah tercatat dua kali.
-- =====================================================================

CREATE TABLE IF NOT EXISTS papan_laporan (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  papan_id    text NOT NULL UNIQUE,              -- nomor rekap dari Telegram
  barn_id     uuid NOT NULL REFERENCES barn(id),
  tanggal     date NOT NULL,                     -- tanggal di papan
  petugas     text,
  isi         jsonb NOT NULL,                    -- hasil baca papan
  hasil       jsonb NOT NULL,                    -- apa yang dicatat dan dilewati
  created_by  uuid NOT NULL REFERENCES app_user(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_papan_barn ON papan_laporan(barn_id, tanggal);

DROP TRIGGER IF EXISTS trg_papan_ro ON papan_laporan;
CREATE TRIGGER trg_papan_ro BEFORE UPDATE OR DELETE ON papan_laporan
  FOR EACH ROW EXECUTE FUNCTION fn_append_only();

GRANT SELECT, INSERT ON papan_laporan TO pf_app;
