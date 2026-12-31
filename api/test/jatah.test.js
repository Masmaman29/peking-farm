// Jalankan dari folder api: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hitungJatah } from '../src/jatah.js';

const pakem = [[1, 7, 28], [8, 14, 72], [15, 21, 125], [22, 28, 170], [29, 999, 210]];
const jatah = (umur, population, feed_plan = null, rasio = 0.6) => hitungJatah({ umur, population, feed_plan }, pakem, rasio);

// Angka layar aplikasi 31 Des 2026.
test('sama dengan layar aplikasi', () => {
  assert.deepEqual(jatah(8, 462), { jenis: 'starter', kg: 16.6 });
  assert.deepEqual(jatah(15, 542), { jenis: 'campuran', kg: 54.2 });
  assert.deepEqual(jatah(22, 563), { jenis: 'campuran', kg: 76.6 });
  assert.deepEqual(jatah(22, 564), { jenis: 'campuran', kg: 76.7 });
  assert.deepEqual(jatah(31, 315), { jenis: 'campuran', kg: 52.9 });
});

test('starter sampai umur 12 hari, campuran mulai 13 hari', () => {
  assert.equal(jatah(12, 100).jenis, 'starter');
  assert.equal(jatah(13, 100).jenis, 'campuran');
});

test('jatah khusus batch dipakai, dan jatah yang tidak ada tidak dikarang', () => {
  assert.equal(jatah(8, 1000, [[1, 99, 100]]).kg, 50);
  assert.equal(hitungJatah({ umur: 8, population: 10 }, [], 0.6).kg, null);
  assert.equal(jatah(20, 100, null, null).kg, null);
});
