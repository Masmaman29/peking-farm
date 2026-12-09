#!/usr/bin/env bash
# =====================================================================
# RESET AR-FARM KE NOL — jalankan di VPS, di folder /opt/peking-farm
#
#   cd /opt/peking-farm && bash ops/reset-nol.sh
#
# Menghapus semua data transaksi (siklus, populasi, kematian, pakan,
# timbang, biaya, penjualan, foto, jejak audit) DAN file foto di disk.
# Kandang, akun pengguna, dan pengaturan master TETAP ada.
#
# TIDAK BISA DIBATALKAN. Tidak ada backup.
# =====================================================================
set -euo pipefail

SQL="ops/RESET-DATA-TRANSAKSI.sql"
FOTO="data/uploads"

if [ ! -f "$SQL" ]; then
  echo "Berhenti: $SQL tidak ditemukan. Jalankan dari folder /opt/peking-farm."
  exit 1
fi

echo "============================================================"
echo " RESET AR-FARM KE NOL"
echo "============================================================"
echo " DIHAPUS  : siklus, populasi, kematian, pakan, timbang,"
echo "            biaya, penjualan, order, foto, jejak audit"
echo " DISIMPAN : kandang, akun pengguna, pengaturan master,"
echo "            jenis pakan, inventaris, produk, pelanggan"
echo ""
echo " TIDAK ADA BACKUP. TIDAK BISA DIBATALKAN."
echo "============================================================"
echo ""
read -r -p "Ketik MULAI-DARI-NOL untuk melanjutkan: " JAWAB

if [ "$JAWAB" != "MULAI-DARI-NOL" ]; then
  echo "Dibatalkan. Tidak ada data yang dihapus."
  exit 1
fi

echo ""
echo "[1/3] Mengosongkan tabel transaksi..."
docker compose exec -T pf-db \
  psql -U postgres -d pekingfarm -v konfirmasi=MULAI-DARI-NOL -f - < "$SQL"

echo ""
echo "[2/3] Menghapus file foto di $FOTO ..."
if [ -d "$FOTO" ]; then
  JUMLAH=$(find "$FOTO" -type f | wc -l)
  find "$FOTO" -mindepth 1 -delete
  echo "      $JUMLAH file foto dihapus."
else
  echo "      Folder $FOTO tidak ada, dilewati."
fi

echo ""
echo "[3/3] Merestart aplikasi..."
docker compose restart pf-app

echo ""
echo "============================================================"
echo " SELESAI. Buka https://os.argrupfarmindonesia.my.id"
echo " Login seperti biasa, lalu buat siklus baru di menu"
echo " 'Siklus Ternak'."
echo "============================================================"
