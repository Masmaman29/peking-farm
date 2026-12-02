/* Membaca WAKTU PENGAMBILAN dari berkas foto (EXIF DateTimeOriginal).
 *
 * Kenapa ada: sejak 2 Des 2026 anak kandang boleh melampirkan foto dari galeri,
 * supaya alur kerja "catat di kertas dulu, pindahkan ke aplikasi sore hari"
 * bisa jalan. Dulu kamera wajib saat itu juga — padahal bangkai yang ditemukan
 * jam 9 pagi sudah dibuang waktu catatannya dimasukkan jam 5 sore, jadi tidak
 * ada yang bisa difoto dan aturannya malah memaksa foto kosong.
 *
 * Yang menggantikan penjagaan itu: foto boleh dari galeri, tapi WAKTUNYA
 * diperiksa. Foto kemarin ditolak.
 *
 * Ditulis sendiri, tanpa pustaka luar, supaya tidak menambah ketergantungan
 * untuk satu pekerjaan sekecil ini. Yang dibaca hanya satu hal: tanggal.
 */

/* Mengembalikan Date, atau null kalau berkasnya tidak menyimpan waktu.
   null BUKAN berarti fotonya palsu — foto yang lewat WhatsApp atau hasil
   tangkapan layar memang catatan waktunya dihapus. Pemanggilnya yang
   memutuskan mau diapakan. */
export function waktuFoto(buf) {
  try {
    if (!buf || buf.length < 4) return null;
    if (buf[0] !== 0xFF || buf[1] !== 0xD8) return null;      // bukan JPEG
    let p = 2;
    while (p + 4 <= buf.length) {
      if (buf[p] !== 0xFF) { p++; continue; }                  // isian penyelaras
      const penanda = buf[p + 1];
      if (penanda === 0xD8 || penanda === 0x01 || (penanda >= 0xD0 && penanda <= 0xD7)) { p += 2; continue; }
      if (penanda === 0xDA || penanda === 0xD9) return null;    // mulai data gambar
      const panjang = buf.readUInt16BE(p + 2);
      if (panjang < 2 || p + 2 + panjang > buf.length) return null;
      if (penanda === 0xE1 && buf.slice(p + 4, p + 10).toString('latin1') === 'Exif\0\0') {
        return bacaTiff(buf.slice(p + 10, p + 2 + panjang));
      }
      p += 2 + panjang;
    }
  } catch { /* berkas rusak atau bentuknya tidak dikenal — anggap tidak ada */ }
  return null;
}

function bacaTiff(t) {
  if (t.length < 8) return null;
  const tanda = t.slice(0, 2).toString('latin1');
  const le = tanda === 'II';
  if (!le && tanda !== 'MM') return null;
  const u16 = o => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = o => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  if (u16(2) !== 0x2A) return null;

  const teksDi = (off, n) => t.slice(off, off + n).toString('latin1').replace(/\0.*$/, '').trim();

  /* Dibaca dua lapis: IFD0 untuk penunjuk ke Exif-IFD dan tanggal cadangan,
     lalu Exif-IFD untuk DateTimeOriginal yang paling tepat. */
  const bacaIfd = (awal) => {
    if (awal + 2 > t.length) return {};
    const n = u16(awal);
    const hasil = {};
    for (let i = 0; i < n; i++) {
      const e = awal + 2 + i * 12;
      if (e + 12 > t.length) break;
      const tag = u16(e), tipe = u16(e + 2), jml = u32(e + 4);
      if (tag === 0x8769) { hasil.exifIfd = u32(e + 8); continue; }
      if ((tag === 0x9003 || tag === 0x0132) && tipe === 2 && jml >= 19) {
        const off = jml <= 4 ? e + 8 : u32(e + 8);
        if (off + jml <= t.length) hasil[tag === 0x9003 ? 'asli' : 'cadangan'] = teksDi(off, jml);
      }
    }
    return hasil;
  };

  const ifd0 = bacaIfd(u32(4));
  const exif = ifd0.exifIfd ? bacaIfd(ifd0.exifIfd) : {};
  return keDate(exif.asli || ifd0.asli || ifd0.cadangan || exif.cadangan);
}

/* EXIF menulis "2026:12:02 09:15:33" — tanpa zona waktu. Jamnya adalah jam
   dinding di tempat foto diambil, jadi dibaca apa adanya dan dibandingkan
   dengan jam dinding farm juga, bukan dikonversi. */
function keDate(s) {
  if (!s) return null;
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s);
  if (!m) return null;
  const [, th, bl, tg, ja, me, dt] = m.map(Number);
  if (th < 2000 || th > 2100 || bl < 1 || bl > 12 || tg < 1 || tg > 31) return null;
  return { teks: `${String(tg).padStart(2, '0')}-${String(bl).padStart(2, '0')}-${th}`,
           tahun: th, bulan: bl, tanggal: tg, jam: ja, menit: me, detik: dt,
           iso: `${th}-${String(bl).padStart(2, '0')}-${String(tg).padStart(2, '0')}T${String(ja).padStart(2, '0')}:${String(me).padStart(2, '0')}:${String(dt).padStart(2, '0')}` };
}

/* Tanggal hari ini menurut jam dinding farm, bukan jam server. */
export function hariIniDiFarm(zona = 'Asia/Jakarta') {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: zona, year: 'numeric', month: '2-digit', day: '2-digit' });
  const [th, bl, tg] = f.format(new Date()).split('-').map(Number);
  return { tahun: th, bulan: bl, tanggal: tg };
}
